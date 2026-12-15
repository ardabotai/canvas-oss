defmodule NovaConnections.Socket do
  @behaviour WebSock
  alias NovaConnections.{Index, Session}

  @impl true
  def init(_) do
    if Index.socket(self()) == :ok do
      Process.send_after(self(), :auth_deadline, 5000)
      Process.send_after(self(), :heartbeat, 30_000)
      {:ok, %{session: nil, ref: nil, alive: true}}
    else
      {:stop, :normal, 1013, %{session: nil}}
    end
  end

  @impl true
  def handle_in({data, [opcode: :text]}, s) do
    case Jason.decode(data) do
      {:ok, %{"type" => "owner", "ownerToken" => token}}
      when s.session == nil and is_binary(token) and byte_size(token) <= 200 ->
        pid = Index.lookup(:owner, token)

        if pid && Session.call(pid, {:attach, self()}) == :ok do
          {:push, {:text, Jason.encode!(%{type: "ready"})},
           %{s | session: pid, ref: Process.monitor(pid)}}
        else
          {:stop, :normal, 1008, s}
        end

      {:ok, %{"type" => "visibility", "visible" => visible}}
      when s.session != nil and is_boolean(visible) ->
        GenServer.cast(s.session, {:visibility, self(), visible})
        {:ok, s}

      {:ok, %{"type" => "ack"} = message} when s.session != nil ->
        GenServer.cast(s.session, {:ack, self(), message})
        {:ok, s}

      _ ->
        {:stop, :normal, 1008, s}
    end
  end

  def handle_in(_, s), do: {:stop, :normal, 1008, s}

  @impl true
  def handle_info({:out, message}, s), do: {:push, {:text, Jason.encode!(message)}, s}
  def handle_info(:revoke, s), do: {:stop, :normal, 4003, s}
  def handle_info(:restart, s), do: {:stop, :normal, 1012, s}
  def handle_info(:replaced, s), do: {:stop, :normal, 4004, s}
  def handle_info(:pair_expired, s), do: {:stop, :normal, 4001, s}

  # Only unclaimed pairing expiry permits automatic browser reconnection.
  def handle_info({:DOWN, ref, :process, _, {:shutdown, :pair_expired}}, %{ref: ref} = s),
    do: {:stop, :normal, 4001, s}

  def handle_info({:DOWN, ref, :process, _, _}, %{ref: ref} = s), do: {:stop, :normal, 1011, s}
  def handle_info(:auth_deadline, %{session: nil} = s), do: {:stop, :normal, 1008, s}
  def handle_info(:auth_deadline, s), do: {:ok, s}
  def handle_info(:heartbeat, %{alive: false} = s), do: {:stop, :normal, 1001, s}

  def handle_info(:heartbeat, s) do
    Process.send_after(self(), :heartbeat, 30_000)
    {:push, {:ping, ""}, %{s | alive: false}}
  end

  @impl true
  def handle_control({_, [opcode: :pong]}, s), do: {:ok, %{s | alive: true}}
  def handle_control(_, s), do: {:ok, s}

  @impl true
  def terminate(_, _), do: :ok
end
