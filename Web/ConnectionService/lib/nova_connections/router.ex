defmodule NovaConnections.Router do
  import Plug.Conn
  alias NovaConnections.{Index, Session, Store}
  def init(opts), do: opts

  def call(conn, _) do
    cond do
      conn.request_path == "/control/socket" and conn.method == "GET" ->
        if get_req_header(conn, "origin") == [Application.fetch_env!(:nova_connections, :origin)] do
          WebSockAdapter.upgrade(conn, NovaConnections.Socket, nil,
            timeout: 65_000,
            max_frame_size: 2_000_000,
            compress: false
          )
        else
          respond(conn, 403, Session.error("forbidden", "Origin is not allowed."))
        end

      String.starts_with?(conn.request_path, "/internal/") ->
        secret = Application.fetch_env!(:nova_connections, :secret)
        supplied = List.first(get_req_header(conn, "authorization")) || ""

        if Plug.Crypto.secure_compare(supplied, "Bearer " <> secret) do
          internal(conn)
        else
          respond(conn, 401, Session.error("unauthorized", "Invalid service authorization."))
        end

      true ->
        respond(conn, 404, Session.error("not_found", "Not found."))
    end
  rescue
    _ -> respond(conn, 400, Session.error("invalid_request", "Invalid request."))
  end

  defp internal(%{request_path: "/internal/health", method: "GET"} = conn),
    do: respond(conn, 200, %{"ok" => true})

  defp internal(%{request_path: "/internal/metrics", method: "GET"} = conn) do
    respond(conn, 200, %{
      sessions: Index.stats(),
      memory_bytes: :erlang.memory(:total),
      process_count: :erlang.system_info(:process_count)
    })
  end

  defp internal(%{method: "POST"} = conn) do
    with {:ok, raw, conn} <-
           read_body(conn, length: 350_000, read_length: 350_000, read_timeout: 5000),
         {:ok, args} when is_map(args) <- Jason.decode(raw) do
      result = dispatch(conn.request_path, args)
      respond(conn, 200, result)
    else
      _ -> respond(conn, 400, Session.error("invalid_request", "Invalid request body."))
    end
  end

  defp internal(conn), do: respond(conn, 405, Session.error("invalid_request", "Use POST."))

  defp dispatch("/internal/create", args) do
    case revoke(args["previousOwner"]) do
      %{"ok" => true} -> Index.create()
      error -> error
    end
  end

  defp dispatch("/internal/revoke", args), do: revoke(args["ownerToken"])

  defp dispatch("/internal/resume", %{"ownerToken" => token}) do
    Session.call(Index.lookup(:owner, token), :resume)
  end

  defp dispatch("/internal/invoke", %{"name" => "disconnect_canvas", "token" => token}) do
    Session.call(Index.lookup(:agent, token), :revoke)
  end

  # MCP supplies a token for pairing_status. It may only inspect its own code.
  # The existing HTTP code-possession bootstrap (nil token) stays unchanged.
  defp dispatch("/internal/invoke", %{
         "name" => "pairing_status",
         "args" => %{"code" => code},
         "token" => token
       })
       when is_binary(token) do
    agent = Index.lookup(:agent, token)

    if agent != nil and agent == Index.lookup(:code, code),
      do: Session.call(agent, :status),
      else: Session.error("unauthorized", "A paired controlToken for this canvas is required.")
  end

  defp dispatch("/internal/invoke", %{
         "name" => "pairing_status",
         "args" => %{"code" => code}
       }) do
    cond do
      not valid_code?(code) ->
        Session.error(
          "code_malformed",
          "Pairing code format is invalid. Re-transcribe it from the QR code or link."
        )

      pid = Index.lookup(:code, code) ->
        Session.call(pid, :status)

      true ->
        tombstone_error(code)
    end
  end

  defp dispatch("/internal/invoke", %{
         "name" => "claim_canvas",
         "args" => %{"code" => code} = args
       }) do
    cond do
      not valid_code?(code) ->
        Session.error(
          "code_malformed",
          "Pairing code format is invalid. Re-transcribe it from the QR code or link."
        )

      pid = Index.lookup(:code, code) ->
        if key = args["claimKey"] do
          secret = Application.fetch_env!(:nova_connections, :secret)

          token =
            :crypto.mac(:hmac, :sha256, secret, "nova-agent-v1:" <> code <> ":" <> key)
            |> Base.url_encode64(padding: false)

          Session.call(pid, {:claim, Index.hash(key), token, args["agentName"]})
        else
          Session.call(pid, {:claim, nil, Index.secret(), args["agentName"]})
        end

      true ->
        tombstone_error(code)
    end
  end

  defp dispatch("/internal/invoke", %{"name" => name, "args" => args, "token" => token})
       when is_map(args) do
    # This interface is private and service-authenticated. Public command schemas
    # remain defined and validated once by the TypeScript HTTP/MCP adapter.
    reads = [
      "get_canvas",
      "get_rendering_status",
      "list_rendering_hosts",
      "get_console",
      "read_component",
      "read_draft",
      "list_templates"
    ]

    mutations = [
      "set_rendering_mode",
      "set_agent_status",
      "prepare_draft",
      "update_draft",
      "discard_draft",
      "publish_draft",
      "create_component",
      "update_component",
      "delete_component",
      "navigate",
      "set_component_data",
      "render",
      "inspect",
      "click",
      "fill",
      "select",
      "execute_script"
    ]

    valid =
      name in reads or
        (name in ["get_operation", "cancel_operation"] and is_binary(args["operationID"])) or
        (name == "queue_component" and args["action"] in ["create", "update"] and
           is_binary(args["source"]) and byte_size(args["source"]) <= 960_000 and
           is_binary(args["operationID"]) and byte_size(args["operationID"]) in 1..640 and
           is_integer(args["expectedRevision"]) and args["expectedRevision"] >= 0 and
           is_integer(args["expiresInSeconds"]) and args["expiresInSeconds"] in 60..86400) or
        (name in mutations and is_binary(args["operationID"]) and
           byte_size(args["operationID"]) in 1..640 and is_integer(args["expectedRevision"]) and
           args["expectedRevision"] >= 0)

    if valid,
      do: Session.call(Index.lookup(:agent, token), {:invoke, name, args}),
      else: Session.error("invalid_request", "Invalid command envelope.")
  end

  defp dispatch(_, _), do: Session.error("invalid_request", "Invalid request.")

  # Pairing codes are 32 unambiguous chars; legacy codes were 43 base64url chars.
  # Anything else is a transcription error, not a lookup miss.
  @code_format ~r/\A(?:[23456789ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz]{32}|[A-Za-z0-9_-]{43})\z/
  defp valid_code?(code) when is_binary(code), do: Regex.match?(@code_format, code)
  defp valid_code?(_), do: false

  defp tombstone_error(code) do
    case Store.get_tombstone(Index.hash(code)) do
      :claimed ->
        Session.error(
          "code_already_claimed",
          "This screen was already claimed. Recover a prior claim with its original claimKey, or ask the owner to select Disconnect, then Reconnect for a fresh link."
        )

      :expired ->
        Session.error(
          "code_expired",
          "Pairing code expired. Ask for the newly displayed link."
        )

      nil ->
        Session.error(
          "code_unknown",
          "Pairing code was not found. Check the exact link or transcription; expiry cannot be confirmed."
        )
    end
  end

  defp revoke(token) do
    case Index.lookup(:owner, token) do
      nil -> %{"ok" => true}
      pid -> Session.call(pid, :revoke)
    end
  end

  defp respond(conn, status, value) do
    conn
    |> put_resp_content_type("application/json")
    |> put_resp_header("cache-control", "no-store")
    |> send_resp(status, Jason.encode!(value))
  end
end
