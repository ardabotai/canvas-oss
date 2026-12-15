defmodule NovaConnections.Store do
  use GenServer

  def start_link(opts),
    do: GenServer.start_link(__MODULE__, opts, name: Keyword.get(opts, :name, __MODULE__))

  def all, do: GenServer.call(__MODULE__, :all)
  def get(id), do: GenServer.call(__MODULE__, {:get, id})
  def put(id, record), do: GenServer.call(__MODULE__, {:put, id, record})
  def delete(id), do: GenServer.call(__MODULE__, {:delete, id})

  # Tombstones record why a pairing code stopped resolving after its session is
  # gone, so claim/status probes can answer expired vs claimed instead of a
  # flat "unavailable". Keyed by the code hash; stale entries read as missing.
  @tombstone_ttl_ms 24 * 60 * 60 * 1_000
  def put_tombstone(code_hash, status) when status in [:claimed, :expired] do
    put("tombstone:" <> code_hash, %{status: status, at: System.system_time(:millisecond)})
  end

  def get_tombstone(code_hash), do: GenServer.call(__MODULE__, {:get_tombstone, code_hash})

  @impl true
  def init(opts) do
    Code.ensure_loaded!(NovaConnections.Session)
    Code.ensure_loaded!(NovaConnections.Queue)
    dir = Keyword.get(opts, :state_dir, Application.get_env(:nova_connections, :state_dir))

    key =
      :crypto.hash(
        :sha256,
        Application.get_env(:nova_connections, :secret, "test-only-memory-store")
      )

    state =
      if dir do
        File.mkdir_p!(dir)
        File.chmod!(dir, 0o700)
        path = Path.join(dir, "pairings.dets")

        {:ok, table} =
          :dets.open_file(Keyword.get(opts, :table, :nova_pairings),
            file: String.to_charlist(path),
            type: :set
          )

        File.chmod!(path, 0o600)

        records =
          :dets.foldl(
            fn {id, encrypted}, acc -> Map.put(acc, id, decode(key, id, encrypted)) end,
            %{},
            table
          )

        %{table: table, key: key, records: records}
      else
        %{table: nil, key: key, records: %{}}
      end

    state =
      Map.merge(state, %{
        tombstone_ttl: Keyword.get(opts, :tombstone_ttl, @tombstone_ttl_ms),
        tombstone_limit: Keyword.get(opts, :tombstone_limit, 4096),
        sweep_interval: Keyword.get(opts, :sweep_interval, 60_000)
      })

    Process.send_after(self(), :sweep, state.sweep_interval)
    {:ok, prune(state)}
  end

  @impl true
  def handle_call({:get_tombstone, hash}, _, s) do
    s = prune(s)

    result =
      case s.records["tombstone:" <> hash] do
        %{status: status} when status in [:claimed, :expired] -> status
        _ -> nil
      end

    {:reply, result, s}
  end

  def handle_call(:all, _, s), do: {:reply, Map.values(s.records), s}
  def handle_call({:get, id}, _, s), do: {:reply, s.records[id], s}

  def handle_call({:put, id, record}, _, s) do
    if s.table do
      iv = :crypto.strong_rand_bytes(12)

      {cipher, tag} =
        :crypto.crypto_one_time_aead(
          :aes_256_gcm,
          s.key,
          iv,
          :erlang.term_to_binary(record),
          id,
          true
        )

      :ok = :dets.insert(s.table, {id, {iv, cipher, tag}})
      :ok = :dets.sync(s.table)
    end

    next = %{s | records: Map.put(s.records, id, record)}
    next = if String.starts_with?(id, "tombstone:"), do: prune(next), else: next
    {:reply, :ok, next}
  end

  def handle_call({:delete, id}, _, s) do
    if s.table do
      :ok = :dets.delete(s.table, id)
      :ok = :dets.sync(s.table)
    end

    {:reply, :ok, %{s | records: Map.delete(s.records, id)}}
  end

  @impl true
  def handle_info(:sweep, s) do
    Process.send_after(self(), :sweep, s.sweep_interval)
    {:noreply, prune(s)}
  end

  # Tombstones are diagnostic only. Never evict sessions or mutation receipts.
  # Prune on startup, writes, reads, and periodically, including from DETS.
  defp prune(s) do
    now = System.system_time(:millisecond)
    tombstones = for {<<"tombstone:", _::binary>> = id, %{at: at}} <- s.records, do: {id, at}
    {expired, live} = Enum.split_with(tombstones, fn {_, at} -> now - at >= s.tombstone_ttl end)

    overflow =
      live |> Enum.sort_by(fn {id, at} -> {at, id} end, :desc) |> Enum.drop(s.tombstone_limit)

    ids = Enum.map(expired ++ overflow, &elem(&1, 0))

    if s.table && ids != [] do
      Enum.each(ids, fn id -> :ok = :dets.delete(s.table, id) end)
      :ok = :dets.sync(s.table)
    end

    %{s | records: Map.drop(s.records, ids)}
  end

  defp decode(key, id, {iv, cipher, tag}) do
    case :crypto.crypto_one_time_aead(:aes_256_gcm, key, iv, cipher, id, tag, false) do
      :error -> raise "Pairing store cannot be decrypted; restore its original service key."
      raw -> decode_term(raw)
    end
  end

  # pairings.dets is AEAD-authenticated with the service key before decode.
  # Prefer [:safe]; existing droplets may still hold terms whose atoms are
  # absent from a clean tip image (prior schema keys). Fall back to an
  # authenticated decode so ConnectionService can boot and keep pairings.
  defp decode_term(raw) do
    try do
      :erlang.binary_to_term(raw, [:safe])
    rescue
      ArgumentError -> :erlang.binary_to_term(raw)
    end
  end

  @impl true
  def terminate(_, %{table: nil}), do: :ok
  def terminate(_, s), do: :dets.close(s.table)
  @impl true
  def format_status(status),
    do: Map.merge(status, %{state: :redacted, message: :redacted, reason: :redacted})
end

defmodule NovaConnections.Restore do
  use GenServer
  def start_link(opts), do: GenServer.start_link(__MODULE__, opts)
  @impl true
  def init(_) do
    :ok = NovaConnections.Index.restore()
    {:ok, nil}
  end
end
