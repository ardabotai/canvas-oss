defmodule NovaConnections.SessionTest do
  use ExUnit.Case, async: false
  alias NovaConnections.{Index, Session, Store}

  setup do
    on_exit(fn ->
      for {_, pid, _, _} <- DynamicSupervisor.which_children(NovaConnections.Sessions),
          do: Session.call(pid, :revoke)
    end)

    :ok
  end

  defp room(opts \\ []) do
    %{"ok" => true, "result" => owner} = Index.create(opts)
    pid = Index.lookup(:owner, owner["ownerToken"])
    assert :ok = Session.call(pid, {:attach, self()})
    {pid, owner}
  end

  defp claimed(opts \\ []) do
    {pid, owner} = room(opts)
    %{"ok" => true, "result" => grant} = Session.call(pid, :claim)
    assert_receive {:out, %{"type" => "claimed"}}
    {pid, owner, grant}
  end

  defp invoke(pid, id \\ "one", name \\ "delete_component") do
    Task.async(fn ->
      Session.call(
        pid,
        {:invoke, name, %{"operationID" => id, "expectedRevision" => 0, "componentID" => "c"}}
      )
    end)
  end

  defp ack(pid, id, result),
    do: GenServer.cast(pid, {:ack, self(), %{"id" => id, "result" => result}})

  test "ephemeral status requires its own receipt without advancing the workspace revision" do
    {pid, _, _} = claimed()
    pending = invoke(pid, "status-one", "set_agent_status")
    assert_receive {:out, %{"type" => "command", "id" => id}}
    ack(pid, id, %{"revision" => 0, "receipt" => "status"})
    assert %{"ok" => true} = Task.await(pending)
    assert %{"ok" => true} = Task.await(invoke(pid, "status-one", "set_agent_status"))
    refute_receive {:out, %{"type" => "command"}}, 30
  end

  test "status cannot claim a component commit receipt" do
    for result <- [
          %{"revision" => 1, "receipt" => "paint"},
          %{"revision" => 1, "receipt" => "status"}
        ] do
      {pid, _, _} = claimed()
      pending = invoke(pid, "status-invalid", "set_agent_status")
      assert_receive {:out, %{"type" => "command", "id" => id}}
      ack(pid, id, result)
      assert %{"error" => %{"code" => "invalid_receipt"}} = Task.await(pending)
    end
  end

  test "draft staging and approval have distinct receipts and deduplicate" do
    for name <- ["prepare_draft", "update_draft", "discard_draft"] do
      {pid, _, _} = claimed()
      pending = invoke(pid, "draft-one", name)
      assert_receive {:out, %{"type" => "command", "id" => id}}
      ack(pid, id, %{"revision" => 0, "receipt" => "draft"})
      assert %{"ok" => true} = Task.await(pending)
      assert %{"ok" => true} = Task.await(invoke(pid, "draft-one", name))
      refute_receive {:out, %{"type" => "command"}}, 30
    end

    for result <- [
          %{"revision" => 0, "receipt" => "draft"},
          %{"revision" => 1, "receipt" => "saved"}
        ] do
      {pid, _, _} = claimed()
      pending = invoke(pid, "publish-invalid", "publish_draft")
      assert_receive {:out, %{"type" => "command", "id" => id}}
      ack(pid, id, result)
      assert %{"error" => %{"code" => "invalid_receipt"}} = Task.await(pending)
    end

    {pid, _, _} = claimed()
    pending = invoke(pid, "publish-valid", "publish_draft")
    assert_receive {:out, %{"type" => "command", "id" => id}}
    ack(pid, id, %{"revision" => 1, "receipt" => "paint"})
    assert %{"ok" => true} = Task.await(pending)
    assert %{"ok" => true} = Task.await(invoke(pid, "publish-valid", "publish_draft"))
    refute_receive {:out, %{"type" => "command"}}, 30
  end

  test "concurrent claims yield exactly one scoped credential" do
    {pid, owner} = room()

    results =
      1..30
      |> Enum.map(fn _ -> Task.async(fn -> Session.call(pid, :claim) end) end)
      |> Task.await_many()

    assert Enum.count(results, & &1["ok"]) == 1
    result = Enum.find(results, & &1["ok"])
    token = result["result"]["controlToken"]
    refute token == owner["ownerToken"]
    assert Index.lookup(:agent, token) == pid
    assert Index.lookup(:agent, owner["ownerToken"]) == nil
    assert Index.lookup(:code, owner["code"]) == pid
    assert %{"error" => %{"code" => "code_already_claimed"}} = Session.call(pid, :claim)
  end

  test "offline claim does not consume the code" do
    %{"result" => owner} = Index.create()
    pid = Index.lookup(:code, owner["code"])
    assert %{"error" => %{"code" => "offline"}} = Session.call(pid, :claim)
    assert :ok = Session.call(pid, {:attach, self()})
    assert %{"ok" => true} = Session.call(pid, :claim)
  end

  test "pairing codes use an unambiguous alphabet" do
    for _ <- 1..50 do
      code = Index.pairing_code()
      assert String.length(code) == 32
      refute String.contains?(code, ["0", "O", "1", "l", "I"])
    end

    %{"result" => owner} = Index.create()
    assert owner["code"] =~ ~r/\A[2-9A-HJKMNP-Zabcdefghjkmnpqrstuvwxyz]{32}\z/
  end

  test "status probe reports validity without consuming the code" do
    {pid, _owner} = room()

    assert %{"ok" => true, "result" => %{"status" => "valid", "expiresInSec" => ttl}} =
             Session.call(pid, :status)

    assert is_integer(ttl) and ttl > 0
    # Probing does not consume: the claim still succeeds afterward.
    assert %{"ok" => true} = Session.call(pid, :claim)
    assert %{"ok" => true, "result" => %{"status" => "claimed"}} = Session.call(pid, :status)
  end

  test "forgotten codes answer expired vs claimed from tombstones" do
    {pid, owner} = room(pair_ttl: 30)
    monitor = Process.monitor(pid)
    assert_receive {:DOWN, ^monitor, :process, ^pid, {:shutdown, :pair_expired}}, 500
    assert :expired = Store.get_tombstone(Index.hash(owner["code"]))

    {pid2, owner2, _grant} = claimed()
    assert %{"ok" => true, "result" => %{"receipt" => "revoked"}} = Session.call(pid2, :revoke)
    assert :claimed = Store.get_tombstone(Index.hash(owner2["code"]))
  end

  test "unclaimed pairing expires but a claimed grant requires explicit revocation" do
    {pid, owner} = room(pair_ttl: 30)
    monitor = Process.monitor(pid)
    assert_receive {:DOWN, ^monitor, :process, ^pid, {:shutdown, :pair_expired}}, 500
    assert_receive :pair_expired
    assert Index.lookup(:code, owner["code"]) == nil

    assert {:stop, :normal, 4001, _} = NovaConnections.Socket.handle_info(:pair_expired, %{})

    assert {:stop, :normal, 4001, _} =
             NovaConnections.Socket.handle_info(
               {:DOWN, monitor, :process, pid, {:shutdown, :pair_expired}},
               %{ref: monitor}
             )

    {pid, _, grant} = claimed(pair_ttl: 30)
    monitor = Process.monitor(pid)
    refute_receive {:DOWN, ^monitor, :process, ^pid, _}, 100
    assert Index.lookup(:agent, grant["controlToken"]) == pid
    assert %{"ok" => true} = Session.call(pid, :revoke)
    assert_receive :revoke
    assert Index.lookup(:agent, grant["controlToken"]) == nil
  end

  test "claiming before pairing expiry keeps the grant alive through the old deadline" do
    {pid, _, grant} = claimed(pair_ttl: 50, grant_ttl: 5000)
    monitor = Process.monitor(pid)
    refute_receive {:DOWN, ^monitor, :process, ^pid, _}, 120
    assert Index.lookup(:agent, grant["controlToken"]) == pid
    assert Process.alive?(pid)
  end

  test "commands wait for browser acknowledgements and deduplicate pending and completed effects" do
    {pid, _, _} = claimed()
    first = invoke(pid)
    assert_receive {:out, %{"type" => "command", "id" => id}}
    second = invoke(pid)
    refute_receive {:out, %{"type" => "command"}}, 30
    assert Task.yield(first, 0) == nil
    ack(pid, id, %{"revision" => 1, "receipt" => "saved"})
    result = Task.await(first)
    assert result["ok"]
    assert Task.await(second) == result
    assert Task.await(invoke(pid)) == result

    assert %{"error" => %{"code" => "operation_conflict"}} =
             Task.await(invoke(pid, "one", "navigate"))

    refute_receive {:out, %{"type" => "command"}}, 30
  end

  test "a missing acknowledgement blocks new effects and late acknowledgements cannot erase uncertainty" do
    {pid, _, _} = claimed(timeout: 20)
    first = invoke(pid)
    assert_receive {:out, %{"id" => id}}
    assert %{"error" => %{"code" => "unknown_outcome"}} = result = Task.await(first)
    ack(pid, id, %{"revision" => 1, "receipt" => "saved"})
    assert Task.await(invoke(pid)) == result
    assert %{"error" => %{"code" => "busy"}} = Task.await(invoke(pid, "two"))
    refute_receive {:out, %{"type" => "command"}}, 30
  end

  test "five-second browser script deadline has a separate transport allowance" do
    {pid, _, _} = claimed(timeout: 500, script_timeout: 20)
    pending = invoke(pid, "script", "execute_script")
    assert_receive {:out, %{"name" => "execute_script"}}
    assert %{"error" => %{"code" => "unknown_outcome"}} = Task.await(pending, 200)
  end

  test "forged, stale and malformed receipts never confer success" do
    {pid, _, _} = claimed()
    task = invoke(pid)
    assert_receive {:out, %{"id" => id}}

    GenServer.cast(
      pid,
      {:ack, spawn(fn -> :ok end),
       %{"id" => id, "result" => %{"revision" => 1, "receipt" => "saved"}}}
    )

    ack(pid, "wrong-command", %{"revision" => 1, "receipt" => "saved"})
    assert Task.yield(task, 10) == nil
    ack(pid, id, %{"revision" => 0, "receipt" => "saved"})
    assert %{"error" => %{"code" => "invalid_receipt"}} = Task.await(task)
    assert %{"error" => %{"code" => "busy"}} = Task.await(invoke(pid, "two"))
  end

  test "render accepts a live paint receipt or an uncommitted draft receipt" do
    {pid, _, _} = claimed()
    pending = invoke(pid, "render-one", "render")
    assert_receive {:out, %{"type" => "command", "id" => id, "name" => "render"}}
    ack(pid, id, %{"revision" => 1, "receipt" => "saved"})
    assert %{"error" => %{"code" => "invalid_receipt"}} = Task.await(pending)

    {pid, _, _} = claimed()
    pending = invoke(pid, "render-paint", "render")
    assert_receive {:out, %{"type" => "command", "id" => id, "name" => "render"}}
    ack(pid, id, %{"revision" => 1, "receipt" => "paint"})
    assert %{"ok" => true} = Task.await(pending)

    {pid, _, _} = claimed()
    pending = invoke(pid, "render-draft", "render")
    assert_receive {:out, %{"type" => "command", "id" => id, "name" => "render"}}
    ack(pid, id, %{"revision" => 0, "receipt" => "draft", "previewRequired" => true})
    assert %{"ok" => true} = Task.await(pending)

    {pid, _, _} = claimed()
    pending = invoke(pid, "render-draft-commit", "render")
    assert_receive {:out, %{"type" => "command", "id" => id, "name" => "render"}}
    ack(pid, id, %{"revision" => 1, "receipt" => "draft"})
    assert %{"error" => %{"code" => "invalid_receipt"}} = Task.await(pending)
  end

  test "create requires a paint receipt and mutation results are bounded" do
    for result <- [
          %{"revision" => 1, "receipt" => "saved"},
          %{"revision" => 1, "receipt" => "paint", "value" => String.duplicate("x", 40_001)}
        ] do
      {pid, _, _} = claimed()
      task = invoke(pid, "create", "create_component")
      assert_receive {:out, %{"id" => id}}
      ack(pid, id, result)
      assert %{"error" => %{"code" => "invalid_receipt"}} = Task.await(task)
    end
  end

  test "browser errors are retained, and a corrected operation may proceed" do
    {pid, _, _} = claimed()
    task = invoke(pid)
    assert_receive {:out, %{"id" => id}}

    GenServer.cast(
      pid,
      {:ack, self(),
       %{"id" => id, "error" => %{"code" => "conflict", "message" => "Revision changed"}}}
    )

    assert %{"error" => %{"code" => "conflict"}} = result = Task.await(task)
    assert Task.await(invoke(pid)) == result
    second = invoke(pid, "second")
    assert_receive {:out, %{"id" => id}}
    ack(pid, id, %{"revision" => 2, "receipt" => "saved"})
    assert Task.await(second)["ok"]
  end

  test "revoke resolves pending calls as unknown, frees budgets and isolates other canvases" do
    {pid, _, grant} = claimed()
    {other, _, other_grant} = claimed()
    task = invoke(pid)
    assert_receive {:out, %{"type" => "command"}}
    assert %{"ok" => true} = Session.call(pid, :revoke)
    assert %{"error" => %{"code" => "unknown_outcome"}} = Task.await(task)
    assert Index.lookup(:agent, grant["controlToken"]) == nil
    assert Index.lookup(:agent, other_grant["controlToken"]) == other
    assert Index.stats().operations == 0
  end

  test "a session crash restores the grant and never replays a pending command" do
    {pid, _, grant} = claimed()
    task = invoke(pid)
    assert_receive {:out, %{"type" => "command"}}
    monitor = Process.monitor(pid)
    Process.exit(pid, :kill)
    assert_receive {:DOWN, ^monitor, :process, ^pid, :killed}
    assert %{"error" => %{"code" => "unknown_outcome"}} = Task.await(task)
    # Index monitor cleanup is asynchronous.
    eventually(fn -> Index.lookup(:agent, grant["controlToken"]) not in [nil, pid] end)
    restored = Index.lookup(:agent, grant["controlToken"])
    assert %{"error" => %{"code" => "unknown_outcome"}} = Task.await(invoke(restored))
    refute_receive {:out, %{"type" => "command"}}, 30
    assert Index.stats().operations == 1
  end

  test "socket death revokes the session even without graceful disconnect" do
    socket =
      spawn(fn ->
        receive do
          :stop -> :ok
        end
      end)

    %{"result" => owner} = Index.create()
    pid = Index.lookup(:owner, owner["ownerToken"])
    assert :ok = Session.call(pid, {:attach, socket})
    monitor = Process.monitor(pid)
    Process.exit(socket, :kill)
    assert_receive {:DOWN, ^monitor, :process, ^pid, _}, 500
    eventually(fn -> Index.lookup(:owner, owner["ownerToken"]) == nil end)
  end

  test "losing indexes restores durable grants and their receipt history" do
    {pid, _, grant} = claimed()
    monitor = Process.monitor(pid)
    old = Process.whereis(Index)
    Process.exit(old, :kill)
    assert_receive {:DOWN, ^monitor, :process, ^pid, _}, 1000
    eventually(fn -> Process.whereis(Index) != nil and Process.whereis(Index) != old end)
    eventually(fn -> Index.lookup(:agent, grant["controlToken"]) not in [nil, pid] end)
  end

  test "claim recovery belongs only to the first agent and survives socket loss" do
    socket =
      spawn(fn ->
        receive do
          :stop -> :ok
        end
      end)

    %{"result" => owner} = Index.create(pair_ttl: 30)
    pid = Index.lookup(:owner, owner["ownerToken"])
    assert :ok = Session.call(pid, {:attach, socket})
    key = Index.hash(Index.secret())
    token = Index.secret()
    assert %{"ok" => true} = Session.call(pid, {:claim, key, token, "codex"})

    assert %{"error" => %{"code" => "code_already_claimed"}} =
             Session.call(pid, {:claim, Index.hash(Index.secret()), Index.secret()})

    Process.exit(socket, :kill)
    Process.sleep(50)

    assert %{"ok" => true, "result" => %{"controlToken" => ^token, "recovered" => true}} =
             Session.call(pid, {:claim, key, token, "different name"})

    assert %{"error" => %{"code" => "offline"}} = Session.call(pid, {:invoke, "get_canvas", %{}})
    assert :ok = Session.call(pid, {:attach, self()})
    assert_receive {:out, %{"type" => "claimed", "agentName" => "codex"}}
    assert %{"ok" => true} = Session.call(pid, :revoke)
    assert Index.lookup(:code, owner["code"]) == nil
    assert Index.lookup(:agent, token) == nil
  end

  defp eventually(fun, n \\ 100)
  defp eventually(fun, 0), do: assert(fun.())

  defp eventually(fun, n) do
    if fun.(),
      do: :ok,
      else:
        (
          Process.sleep(5)
          eventually(fun, n - 1)
        )
  end
end
