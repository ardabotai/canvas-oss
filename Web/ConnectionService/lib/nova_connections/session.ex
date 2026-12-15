defmodule NovaConnections.Session do
  use GenServer, restart: :temporary
  alias NovaConnections.{Index, Store, Queue}

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts)

  def error(code, message),
    do: %{"ok" => false, "error" => %{"code" => code, "message" => message}}

  def unknown,
    do:
      error(
        "unknown_outcome",
        "The browser outcome is unknown. Effects may have occurred; do not repeat automatically. Reconnect and inspect the canvas."
      )

  def now, do: System.monotonic_time(:millisecond)

  def call(nil, _),
    do: error("unauthorized", "Control access was revoked or is unknown. Pair again.")

  def call(pid, message) do
    GenServer.call(pid, message, 30_000)
  catch
    :exit, _ -> unknown()
  end

  @impl true
  def init(opts) do
    if record = Keyword.get(opts, :snapshot) do
      s =
        Map.merge(record, %{
          socket: nil,
          socket_ref: nil,
          pending: nil,
          expires: nil,
          blocked: true,
          visible: nil
        })

      for {_, op} <- Queue.waiting(s.operations), do: schedule_expiry(op)
      {:ok, expire_queue(s)}
    else
      ttl = Keyword.get(opts, :pair_ttl, 600_000)
      Process.send_after(self(), :expire, ttl)

      {:ok,
       %{
         id: Keyword.fetch!(opts, :id),
         keys: Keyword.fetch!(opts, :keys),
         claim_key: nil,
         socket: nil,
         socket_ref: nil,
         claimed: false,
         expires: now() + ttl,
         timeout: Keyword.get(opts, :timeout, 25_000),
         script_timeout: Keyword.get(opts, :script_timeout, 6000),
         pending: nil,
         blocked: false,
         visible: nil,
         operations: %{}
       }}
    end
  end

  @impl true
  def handle_call(:revoke, _from, s) do
    :ok = Store.delete(s.id)
    Index.forget(self())
    if s.socket, do: send(s.socket, :revoke)
    if s.pending, do: Enum.each(s.pending.waiters, &GenServer.reply(&1, unknown()))

    {:stop, :normal, %{"ok" => true, "result" => %{"receipt" => "revoked"}},
     %{s | pending: nil, socket: nil}}
  end

  def handle_call(:resume, _from, s) do
    if s.claimed do
      {:reply, %{"ok" => true, "result" => %{"claimed" => true}}, s}
    else
      {:reply, error("invalid_pairing", "This screen has not been paired yet."), s}
    end
  end

  def handle_call({:attach, socket}, _from, s) do
    # Replacing a socket is allowed only with the owner's secret. The browser
    # resets its execution frame before reattaching; never replay pending work.
    if s.claimed or now() < s.expires do
      if s.socket_ref, do: Process.demonitor(s.socket_ref, [:flush])
      if s.socket && s.socket != socket, do: send(s.socket, :replaced)
      s = if s.pending, do: finish(s, unknown(), true), else: s
      if s.claimed, do: notify_claim(socket, s)

      {:reply, :ok,
       %{s | socket: socket, socket_ref: Process.monitor(socket), blocked: false, visible: nil}}
    else
      {:reply, error("unauthorized", "Invalid owner connection."), s}
    end
  end

  # Legacy clients may claim once without response recovery. New clients save a
  # random claimKey first; only that same key can recover the first claim.
  def handle_call(:claim, from, s), do: handle_call({:claim, nil, Index.secret()}, from, s)

  def handle_call({:claim, key, token}, from, s),
    do: handle_call({:claim, key, token, nil}, from, s)

  def handle_call({:claim, claim_key, token, agent_name}, _from, s) do
    cond do
      s.claimed && claim_key != nil && s.claim_key == claim_key ->
        {:reply,
         %{
           "ok" => true,
           "result" => %{"controlToken" => token, "expiresAt" => nil, "recovered" => true}
         }, s}

      s.claimed ->
        {:reply,
         error(
           "code_already_claimed",
           "This screen was already claimed. Recover a prior claim with its original claimKey, or ask the owner to select Disconnect, then Reconnect for a fresh link."
         ), s}

      now() >= s.expires ->
        tombstone(s, :expired)

        {:reply,
         error(
           "code_expired",
           "Pairing code expired. Ask for the newly displayed link."
         ), s}

      s.socket == nil or not Process.alive?(s.socket) ->
        {:reply, error("offline", "The browser is offline."), s}

      true ->
        keys = [{:agent, Index.hash(token)} | s.keys]

        s =
          Map.put(
            %{s | claimed: true, expires: nil, claim_key: claim_key, keys: keys},
            :agent_name,
            agent_name
          )

        persist(s)
        tombstone(s, :claimed)
        :ok = Index.grant(self(), keys)
        notify_claim(s.socket, s)
        {:reply, %{"ok" => true, "result" => %{"controlToken" => token, "expiresAt" => nil}}, s}
    end
  end

  # Non-consuming pairing probe: lets an agent verify a transcribed code before
  # spending the one-time claim on it.
  def handle_call(:status, _from, s) do
    result =
      cond do
        s.claimed -> %{"status" => "claimed"}
        now() >= s.expires -> %{"status" => "expired"}
        true -> %{"status" => "valid", "expiresInSec" => max(0, div(s.expires - now(), 1_000))}
      end

    {:reply, %{"ok" => true, "result" => result}, s}
  end

  def handle_call({:invoke, "queue_component", args}, _from, s) do
    s = expire_queue(s)
    key = args["operationID"]

    fingerprint =
      :crypto.hash(:sha256, :erlang.term_to_binary({"queue_component", args}, [:deterministic]))

    old = s.operations[key]

    cond do
      not s.claimed ->
        {:reply, error("unauthorized", "Pair this canvas first."), s}

      old && old.fingerprint != fingerprint ->
        {:reply, error("operation_conflict", "Operation ID was used with different arguments."),
         s}

      old ->
        {:reply, old.result, s}

      not Queue.capacity?(s.operations, args) ->
        {:reply,
         error(
           "capacity",
           "Queue is full: at most 10 updates and 1MB per canvas. Cancel queued work or wait for expiry."
         ), s}

      Index.reserve(self()) != :ok ->
        {:reply, error("capacity", "Operation receipt capacity reached."), s}

      true ->
        op = Queue.new(args, fingerprint, map_size(s.operations))
        next = %{s | operations: Map.put(s.operations, key, op)}
        persist(next)
        schedule_expiry(op)
        send(self(), :drain_queue)
        {:reply, op.result, next}
    end
  end

  def handle_call({:invoke, name, %{"operationID" => key}}, _from, s)
      when name in ["get_operation", "cancel_operation"] do
    s = expire_queue(s)

    case s.operations[key] do
      %{job: _} = op ->
        cond do
          name == "get_operation" ->
            {:reply, op.result, s}

          op.result["result"]["status"] == "applying" ->
            {:reply,
             error("busy", "This update is already applying; cancellation cannot undo effects."),
             s}

          op.result["result"]["status"] != "queued" ->
            {:reply, op.result, s}

          true ->
            op = Queue.status(op, "canceled")
            next = %{s | operations: Map.put(s.operations, key, op)}
            persist(next)
            {:reply, op.result, next}
        end

      _ ->
        {:reply, error("not_found", "Queued operation not found."), s}
    end
  end

  def handle_call({:invoke, name, args}, from, s) do
    mutation =
      name not in [
        "get_canvas",
        "get_rendering_status",
        "list_rendering_hosts",
        "get_console",
        "read_component",
        "read_draft"
      ]

    key = if mutation, do: args["operationID"]
    fingerprint = :crypto.hash(:sha256, :erlang.term_to_binary({name, args}, [:deterministic]))
    old = if key, do: s.operations[key]

    cond do
      not s.claimed ->
        {:reply, error("unauthorized", "Control access was revoked or is unknown. Pair again."),
         s}

      old != nil and old.fingerprint != fingerprint ->
        {:reply, error("operation_conflict", "Operation ID was used with different arguments."),
         s}

      old != nil and old.result != nil ->
        {:reply, old.result, s}

      old != nil ->
        if length(s.pending.waiters) < 32 do
          {:noreply, put_in(s.pending.waiters, [from | s.pending.waiters])}
        else
          {:reply, error("capacity", "Too many requests waiting for this operation."), s}
        end

      s.socket == nil or not Process.alive?(s.socket) ->
        {:reply, error("offline", "The browser is offline."), s}

      s.visible == false and mutation ->
        {:reply,
         error(
           "background",
           "Canvas is in the background. Return the live screen to the foreground for draft review and publication. Immediate source updates may be queued separately; live actions require visibility."
         ), s}

      (s.blocked and mutation) or s.pending != nil ->
        {:reply,
         error(
           "busy",
           "A browser operation is still in progress or uncertain. Reconnect and inspect the canvas before continuing."
         ), s}

      mutation and Index.reserve(self()) != :ok ->
        {:reply,
         error(
           "capacity",
           "Operation history is full. Explicitly disconnect and pair again to start a new history."
         ), s}

      true ->
        id = Index.secret()

        timer =
          Process.send_after(
            self(),
            {:deadline, id},
            if(name in ["execute_script", "inspect", "click", "fill", "select"],
              do: s.script_timeout,
              else: s.timeout
            )
          )

        pending = %{
          id: id,
          key: key,
          name: name,
          timer: timer,
          waiters: [from],
          mutation: mutation,
          expected_revision: args["expectedRevision"]
        }

        operations =
          if key,
            do: Map.put(s.operations, key, %{fingerprint: fingerprint, result: nil}),
            else: s.operations

        next = %{s | pending: pending, operations: operations}
        # Durable unknown-outcome tombstone BEFORE dispatch protects lost receipts
        # and hard crashes. Only the browser's acknowledgement replaces it.
        persist(next)
        send(s.socket, {:out, %{"type" => "command", "id" => id, "name" => name, "args" => args}})
        {:noreply, next}
    end
  end

  @impl true
  def handle_cast({:visibility, socket, visible}, %{socket: socket} = s) do
    send(self(), :drain_queue)
    {:noreply, %{s | visible: visible}}
  end

  # Only an explicit refusal before execution can safely go back into the queue.
  def handle_cast(
        {:ack, socket, %{"id" => id, "deferred" => true}},
        %{socket: socket, pending: %{id: id, queued: true} = p} = s
      ) do
    Process.cancel_timer(p.timer)
    op = Queue.status(s.operations[p.key], "queued")

    next =
      expire_queue(%{
        s
        | pending: nil,
          visible: false,
          operations: Map.put(s.operations, p.key, op)
      })

    persist(next)
    {:noreply, next}
  end

  def handle_cast(
        {:ack, socket, %{"id" => id} = message},
        %{socket: socket, pending: %{id: id} = p} = s
      ) do
    result = receipt(message, p)
    # A malformed receipt cannot establish whether a mutation committed.
    blocked = get_in(result, ["error", "code"]) == "invalid_receipt"
    {:noreply, finish(s, result, blocked)}
  end

  def handle_cast(_, s), do: {:noreply, s}

  @impl true
  def handle_info(:queue_expire, s), do: {:noreply, expire_queue(s)}

  def handle_info(:drain_queue, s) do
    s = expire_queue(s)

    if s.claimed and s.visible == true and s.socket != nil and Process.alive?(s.socket) and
         not s.blocked and s.pending == nil do
      case Queue.waiting(s.operations) do
        [{key, op} | _] ->
          id = Index.secret()
          deadline = min(op.job.expires, Queue.wall_now() + s.timeout)
          timer = Process.send_after(self(), {:deadline, id}, max(1, deadline - Queue.wall_now()))

          pending = %{
            id: id,
            key: key,
            name: op.job.name,
            queued: true,
            timer: timer,
            waiters: [],
            mutation: true,
            expected_revision: op.job.args["expectedRevision"]
          }

          next = %{
            s
            | pending: pending,
              operations: Map.put(s.operations, key, Queue.status(op, "applying"))
          }

          # A crash after dispatch must never replay code with possible effects.
          persist(next)

          send(
            s.socket,
            {:out,
             %{
               "type" => "command",
               "id" => id,
               "name" => op.job.name,
               "args" => op.job.args,
               "queued" => true,
               "deadline" => deadline
             }}
          )

          {:noreply, next}

        [] ->
          {:noreply, s}
      end
    else
      {:noreply, s}
    end
  end

  def handle_info({:deadline, id}, %{pending: %{id: id}} = s),
    do: {:noreply, finish(s, unknown(), true)}

  def handle_info({:deadline, _}, s), do: {:noreply, s}

  def handle_info({:DOWN, ref, :process, _, _}, %{socket_ref: ref} = s) do
    s = if s.pending, do: finish(s, unknown(), true), else: s

    if s.claimed do
      {:noreply, %{s | socket: nil, socket_ref: nil}}
    else
      Index.forget(self())
      {:stop, :normal, %{s | socket: nil}}
    end
  end

  def handle_info(:expire, s) do
    if not s.claimed and now() >= s.expires do
      # Remove credentials before the browser can request a replacement session.
      tombstone(s, :expired)
      Index.forget(self())
      {:stop, {:shutdown, :pair_expired}, s}
    else
      {:noreply, s}
    end
  end

  defp receipt(%{"error" => %{"code" => code, "message" => message}}, _)
       when is_binary(code) and is_binary(message),
       do: error(String.slice(code, 0, 80), String.slice(message, 0, 1000))

  defp receipt(%{"result" => result}, p) when is_map(result) do
    expected =
      case p.name do
        name
        when name in [
               "create_component",
               "update_component",
               "publish_draft",
               "render",
               "navigate"
             ] ->
          ["paint"]

        name when name in ["execute_script", "inspect", "click", "fill", "select"] ->
          ["executed"]

        "delete_component" ->
          ["saved", "paint"]

        _ ->
          ["saved", "paint"]
      end

    valid =
      not p.mutation or
        (p.name in ["set_agent_status", "set_rendering_mode"] and
           result["revision"] == p.expected_revision and
           result["receipt"] == "status") or
        (p.name in ["prepare_draft", "update_draft", "discard_draft"] and
           result["revision"] == p.expected_revision and result["receipt"] == "draft") or
        (p.name == "render" and result["receipt"] == "draft" and
           result["revision"] == p.expected_revision) or
        (p.name not in [
           "set_rendering_mode",
           "set_agent_status",
           "prepare_draft",
           "update_draft",
           "discard_draft"
         ] and
           is_integer(result["revision"]) and
           result["revision"] > p.expected_revision and
           result["receipt"] in expected)

    # Reads may contain source up to 240KB. Draft mutation receipts contain metadata only.
    limit = if p.mutation, do: 40_000, else: 1_000_000

    if valid and byte_size(Jason.encode!(result)) <= limit do
      %{"ok" => true, "result" => result}
    else
      error(
        "invalid_receipt",
        "Browser did not provide a valid bounded commit receipt. Effects may have occurred."
      )
    end
  end

  defp receipt(_, _),
    do:
      error(
        "invalid_receipt",
        "Browser did not provide a valid commit receipt. Effects may have occurred."
      )

  # A self-reported label belongs to the first grant, including after recovery.
  # Older durable records do not have a name.
  defp notify_claim(socket, s) do
    send(socket, {:out, %{"type" => "claimed", "agentName" => s[:agent_name]}})
  end

  defp persist(s) do
    if s.claimed do
      operations =
        Map.new(s.operations, fn {key, op} -> {key, Queue.durable(op)} end)

      record =
        Map.take(s, [:id, :keys, :claim_key, :agent_name, :claimed, :timeout, :script_timeout])

      :ok = Store.put(s.id, Map.put(record, :operations, operations))
    end

    :ok
  end

  # Records why a pairing code stopped resolving after the session is forgotten,
  # so later probes can answer expired vs claimed. Keyed by the code hash.
  defp tombstone(s, status) do
    if hash = code_hash(s), do: Store.put_tombstone(hash, status)
    :ok
  end

  defp code_hash(s),
    do:
      Enum.find_value(s.keys, fn
        {:code, h} -> h
        _ -> nil
      end)

  defp finish(s, result, blocked) do
    p = s.pending
    Process.cancel_timer(p.timer)

    operations =
      if p.key,
        do: Map.update!(s.operations, p.key, &Queue.complete(&1, result)),
        else: s.operations

    next = %{s | pending: nil, operations: operations, blocked: blocked}
    persist(next)
    Enum.each(p.waiters, &GenServer.reply(&1, result))
    send(self(), :drain_queue)
    next
  end

  defp schedule_expiry(op),
    do: Process.send_after(self(), :queue_expire, max(1, op.job.expires - Queue.wall_now()))

  defp expire_queue(s) do
    operations = Queue.expire(s.operations)
    next = %{s | operations: operations}
    if operations != s.operations, do: persist(next)
    next
  end

  @impl true
  def terminate(reason, s) do
    if s.pending, do: Enum.each(s.pending.waiters, &GenServer.reply(&1, unknown()))

    if s.socket do
      message = if reason == {:shutdown, :pair_expired}, do: :pair_expired, else: :restart
      send(s.socket, message)
    end

    :ok
  end

  @impl true
  def format_status(status),
    do: Map.merge(status, %{state: :redacted, message: :redacted, reason: :redacted})
end
