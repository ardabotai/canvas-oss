defmodule NovaConnections.Index do
  use GenServer
  alias NovaConnections.{Session, Store}

  def start_link(opts), do: GenServer.start_link(__MODULE__, opts, name: __MODULE__)
  def secret, do: Base.url_encode64(:crypto.strong_rand_bytes(32), padding: false)
  def hash(value) when is_binary(value), do: :crypto.hash(:sha256, value)
  def hash(_), do: nil

  # Pairing codes are transcribed by humans from QR codes, photos, and links,
  # so they use an unambiguous alphabet with no 0/O or 1/l/I.
  @pairing_alphabet "23456789ABCDEFGHJKMNPQRSTUVWXYZabcdefghjkmnpqrstuvwxyz"
  def pairing_code(length \\ 32) do
    size = byte_size(@pairing_alphabet)

    :crypto.strong_rand_bytes(length)
    |> :binary.bin_to_list()
    |> Enum.map_join(&binary_part(@pairing_alphabet, rem(&1, size), 1))
  end

  def create(opts \\ []), do: GenServer.call(__MODULE__, {:create, opts})
  def lookup(kind, token), do: GenServer.call(__MODULE__, {:lookup, kind, hash(token)})
  def grant(pid, keys), do: GenServer.call(__MODULE__, {:grant, pid, keys})
  def restore, do: GenServer.call(__MODULE__, :restore, 30_000)
  def reserve(pid), do: GenServer.call(__MODULE__, {:reserve, pid})
  def forget(pid), do: GenServer.call(__MODULE__, {:forget, pid})
  def socket(pid), do: GenServer.call(__MODULE__, {:socket, pid})
  def stats, do: GenServer.call(__MODULE__, :stats)

  @impl true
  def init(opts) do
    {:ok,
     %{
       tokens: %{},
       rooms: %{},
       sockets: %{},
       operations: 0,
       max_rooms: Keyword.get(opts, :max_rooms, 128),
       max_operations: Keyword.get(opts, :max_operations, 2000)
     }}
  end

  @impl true
  def handle_call({:create, opts}, _from, s) do
    if map_size(s.rooms) >= s.max_rooms do
      {:reply, Session.error("capacity", "Connection capacity reached. Try again later."), s}
    else
      owner = secret()
      code = pairing_code()
      tokens = [{:owner, hash(owner)}, {:code, hash(code)}]
      id = hash(owner)

      {:ok, pid} =
        DynamicSupervisor.start_child(
          NovaConnections.Sessions,
          {Session, Keyword.merge(opts, id: id, keys: tokens)}
        )

      ref = Process.monitor(pid)
      room = %{id: id, ref: ref, tokens: tokens, operations: 0}

      s = %{
        s
        | rooms: Map.put(s.rooms, pid, room),
          tokens: Enum.reduce(tokens, s.tokens, &Map.put(&2, &1, pid))
      }

      ttl = Keyword.get(opts, :pair_ttl, 600_000)

      {:reply,
       %{
         "ok" => true,
         "result" => %{
           "ownerToken" => owner,
           "code" => code,
           "expiresAt" => System.system_time(:millisecond) + ttl
         }
       }, s}
    end
  end

  def handle_call({:lookup, kind, hash}, _from, s),
    do: {:reply, Map.get(s.tokens, {kind, hash}), s}

  def handle_call(:restore, _from, s) do
    {:reply, :ok, Enum.reduce(Store.all(), s, &restore_record/2)}
  end

  def handle_call({:grant, pid, keys}, _from, s) do
    case s.rooms[pid] do
      nil ->
        {:reply, :error, s}

      room ->
        tokens = s.tokens |> Map.drop(room.tokens)
        tokens = Enum.reduce(keys, tokens, &Map.put(&2, &1, pid))
        room = %{room | tokens: keys}
        {:reply, :ok, %{s | tokens: tokens, rooms: Map.put(s.rooms, pid, room)}}
    end
  end

  def handle_call({:reserve, pid}, _from, s) do
    case s.rooms[pid] do
      %{operations: n} = room when n < 1000 and s.operations < s.max_operations ->
        {:reply, :ok,
         %{
           s
           | operations: s.operations + 1,
             rooms: Map.put(s.rooms, pid, %{room | operations: n + 1})
         }}

      _ ->
        {:reply, :full, s}
    end
  end

  def handle_call({:forget, pid}, _from, s), do: {:reply, :ok, remove(s, pid)}

  def handle_call({:socket, pid}, _from, s) do
    if map_size(s.sockets) >= s.max_rooms do
      {:reply, :full, s}
    else
      {:reply, :ok, %{s | sockets: Map.put(s.sockets, pid, Process.monitor(pid))}}
    end
  end

  def handle_call(:stats, _from, s) do
    {:reply, %{rooms: map_size(s.rooms), sockets: map_size(s.sockets), operations: s.operations},
     s}
  end

  @impl true
  def handle_info({:DOWN, ref, :process, pid, _}, s) do
    s = if s.sockets[pid] == ref, do: %{s | sockets: Map.delete(s.sockets, pid)}, else: s
    record = if s.rooms[pid], do: Store.get(s.rooms[pid].id)
    s = remove(s, pid)
    {:noreply, if(record, do: restore_record(record, s), else: s)}
  end

  # Tombstone records (see Store.put_tombstone/2) are not sessions; skip them.
  defp restore_record(%{id: _} = record, s) do
    {:ok, pid} =
      DynamicSupervisor.start_child(NovaConnections.Sessions, {Session, [snapshot: record]})

    room = %{
      id: record.id,
      ref: Process.monitor(pid),
      tokens: record.keys,
      operations: map_size(record.operations)
    }

    %{
      s
      | rooms: Map.put(s.rooms, pid, room),
        tokens: Enum.reduce(record.keys, s.tokens, &Map.put(&2, &1, pid)),
        operations: s.operations + room.operations
    }
  end

  defp restore_record(_record, s), do: s

  defp remove(s, pid) do
    case Map.pop(s.rooms, pid) do
      {nil, _} ->
        s

      {room, rooms} ->
        Process.demonitor(room.ref, [:flush])

        %{
          s
          | rooms: rooms,
            tokens: Map.drop(s.tokens, room.tokens),
            operations: s.operations - room.operations
        }
    end
  end

  @impl true
  def format_status(status),
    do: Map.merge(status, %{state: :redacted, message: :redacted, reason: :redacted})
end
