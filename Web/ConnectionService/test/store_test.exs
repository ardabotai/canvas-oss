defmodule NovaConnections.StoreTest do
  use ExUnit.Case, async: false
  alias NovaConnections.Store

  setup do
    dir = Path.join(System.tmp_dir!(), "nova-store-#{System.unique_integer([:positive])}")
    on_exit(fn -> File.rm_rf!(dir) end)

    opts = [
      name: :nova_review_store,
      table: :nova_review_table,
      state_dir: dir,
      tombstone_limit: 2
    ]

    %{opts: opts}
  end

  defp put(pid, id, record), do: GenServer.call(pid, {:put, id, record})
  defp get(pid, id), do: GenServer.call(pid, {:get, id})

  test "bounds tombstones in memory and DETS without evicting session receipts", %{opts: opts} do
    pid = start_supervised!({Store, opts})
    session = %{id: "session", operations: %{"one" => %{result: "receipt"}}}
    put(pid, "session", session)

    for n <- 1..8 do
      put(pid, "tombstone:#{n}", %{status: :expired, at: System.system_time(:millisecond)})
    end

    assert length(GenServer.call(pid, :all)) == 3
    assert :dets.info(:nova_review_table, :size) == 3
    assert get(pid, "session") == session
    stop_supervised!(Store)
    restored = start_supervised!({Store, opts})
    assert length(GenServer.call(restored, :all)) == 3
    assert get(restored, "session") == session
  end

  test "periodically deletes expired tombstones from memory and DETS", %{opts: opts} do
    pid = start_supervised!({Store, opts ++ [tombstone_ttl: 30, sweep_interval: 10]})
    put(pid, "tombstone:periodic", %{status: :expired, at: System.system_time(:millisecond)})
    assert get(pid, "tombstone:periodic") != nil
    await_deleted(pid, "tombstone:periodic", 100)
    assert :dets.lookup(:nova_review_table, "tombstone:periodic") == []
  end

  test "startup removes legacy stale tombstones from the encrypted disk store", %{opts: opts} do
    pid = start_supervised!({Store, opts})
    put(pid, "session", %{id: "session", operations: %{}})
    # Seed an encrypted legacy entry directly: old releases never pruned these.
    id = "tombstone:legacy"

    key =
      :crypto.hash(
        :sha256,
        Application.get_env(:nova_connections, :secret, "test-only-memory-store")
      )

    now = System.system_time(:millisecond)

    entries =
      [{id, %{status: :claimed, at: now - 90_000_000}}] ++
        for n <- 1..4, do: {"tombstone:legacy-live-#{n}", %{status: :expired, at: now}}

    for {entry_id, record} <- entries do
      iv = :crypto.strong_rand_bytes(12)

      {cipher, tag} =
        :crypto.crypto_one_time_aead(
          :aes_256_gcm,
          key,
          iv,
          :erlang.term_to_binary(record),
          entry_id,
          true
        )

      :ok = :dets.insert(:nova_review_table, {entry_id, {iv, cipher, tag}})
    end

    :ok = :dets.sync(:nova_review_table)
    stop_supervised!(Store)
    restored = start_supervised!({Store, opts})
    assert get(restored, id) == nil
    assert :dets.lookup(:nova_review_table, id) == []
    assert length(GenServer.call(restored, :all)) == 3
    assert :dets.info(:nova_review_table, :size) == 3
    assert get(restored, "session") == %{id: "session", operations: %{}}
  end

  test "boots from DETS when a legacy encrypted term needs atoms beyond [:safe]", %{opts: opts} do
    pid = start_supervised!({Store, opts})
    put(pid, "session", %{id: "session", operations: %{}})

    key =
      :crypto.hash(
        :sha256,
        Application.get_env(:nova_connections, :secret, "test-only-memory-store")
      )

    # Craft ETF for %{<unknown_atom> => true} without creating the atom in this VM,
    # so binary_to_term(..., [:safe]) would raise ArgumentError on a clean image.
    atom_name = "nova_legacy_pairing_atom_#{System.unique_integer([:positive])}"
    legacy = etf_atom_map(atom_name)
    id = "legacy-safe-fallback"
    iv = :crypto.strong_rand_bytes(12)

    {cipher, tag} =
      :crypto.crypto_one_time_aead(:aes_256_gcm, key, iv, legacy, id, true)

    :ok = :dets.insert(:nova_review_table, {id, {iv, cipher, tag}})
    :ok = :dets.sync(:nova_review_table)
    stop_supervised!(Store)

    restored = start_supervised!({Store, opts})
    record = get(restored, id)
    assert record == %{String.to_existing_atom(atom_name) => true}
    assert get(restored, "session") == %{id: "session", operations: %{}}
  end

  defp await_deleted(pid, id, remaining) do
    if get(pid, id) != nil do
      assert remaining > 0
      Process.sleep(10)
      await_deleted(pid, id, remaining - 1)
    end
  end

  # EXTERNAL_TERM_FORMAT map with one SMALL_ATOM_UTF8_EXT key → atom true.
  # Does not intern the key atom until binary_to_term runs without [:safe].
  # Booleans are atoms in ETF (no TRUE_EXT tag).
  defp etf_atom_map(name) when is_binary(name) and byte_size(name) < 256 do
    key = <<119, byte_size(name)::8, name::binary>>
    true_atom = <<119, 4, "true">>
    <<131, 116, 0, 0, 0, 1, key::binary, true_atom::binary>>
  end
end
