defmodule NovaConnections.QueueTest do
  use ExUnit.Case, async: false
  alias NovaConnections.{Index, Session, Store, Queue}

  setup do
    on_exit(fn ->
      for {_, pid, _, _} <- DynamicSupervisor.which_children(NovaConnections.Sessions),
          do: Session.call(pid, :revoke)
    end)

    :ok
  end

  defp room do
    %{"result" => owner} = Index.create()
    pid = Index.lookup(:owner, owner["ownerToken"])
    :ok = Session.call(pid, {:attach, self()})
    %{"ok" => true, "result" => grant} = Session.call(pid, :claim)
    assert_receive {:out, %{"type" => "claimed"}}
    {pid, owner, grant}
  end

  defp args(id),
    do: %{
      "operationID" => id,
      "expectedRevision" => 0,
      "action" => "create",
      "format" => "html",
      "title" => "Queued",
      "source" => "<h1>Queued</h1>",
      "expiresInSeconds" => 3600
    }

  defp enqueue(pid, id), do: Session.call(pid, {:invoke, "queue_component", args(id)})
  defp status(pid, id), do: Session.call(pid, {:invoke, "get_operation", %{"operationID" => id}})
  defp visible(pid, value), do: GenServer.cast(pid, {:visibility, self(), value})
  defp record(owner), do: Store.get(Index.hash(owner["ownerToken"]))

  defp restart(pid, owner) do
    ref = Process.monitor(pid)
    Process.exit(pid, :kill)
    assert_receive {:DOWN, ^ref, :process, ^pid, _}
    lookup = fn -> Index.lookup(:owner, owner["ownerToken"]) end

    Enum.reduce_while(1..100, nil, fn _, _ ->
      next = lookup.()

      if next && next != pid,
        do: {:halt, next},
        else:
          (
            Process.sleep(5)
            {:cont, nil}
          )
    end)
  end

  test "queued requests deduplicate, survive restart offline, then require actual paint acknowledgement" do
    {pid, owner, _} = room()
    visible(pid, false)
    first = enqueue(pid, "a")
    assert %{"ok" => true, "result" => %{"status" => "queued", "expiresAt" => expiry}} = first
    assert expiry > Queue.wall_now()
    assert enqueue(pid, "a") == first

    assert %{"error" => %{"code" => "operation_conflict"}} =
             Session.call(
               pid,
               {:invoke, "queue_component", Map.put(args("a"), "title", "Changed")}
             )

    refute_receive {:out, %{"type" => "command"}}, 20
    next = restart(pid, owner)
    assert is_pid(next)
    assert status(next, "a") == first
    assert record(owner).operations["a"].job.args["source"] == "<h1>Queued</h1>"
    :ok = Session.call(next, {:attach, self()})
    visible(next, true)
    assert_receive {:out, %{"type" => "command", "id" => id, "queued" => true}}, 500
    assert %{"result" => %{"status" => "applying"}} = status(next, "a")
    assert %{"result" => %{"status" => "unknown_outcome"}} = record(owner).operations["a"].result
    refute Map.has_key?(record(owner).operations["a"].job, :args)

    GenServer.cast(
      next,
      {:ack, self(), %{"id" => id, "result" => %{"revision" => 1, "receipt" => "paint"}}}
    )

    assert %{"result" => %{"status" => "rendered", "outcome" => %{"ok" => true}}} =
             status(next, "a")

    refute Map.has_key?(record(owner).operations["a"].job, :args)
    assert enqueue(next, "a") == status(next, "a")
    refute_receive {:out, %{"type" => "command"}}, 20
  end

  test "expiry scrubs persisted source and never refreshes TTL on retry" do
    {pid, owner, _} = room()
    enqueue(pid, "expiring")
    # Move the stored deadline rather than waiting an hour in a deterministic test.
    :sys.replace_state(pid, fn s ->
      put_in(s, [:operations, "expiring", :job, :expires], Queue.wall_now() - 1)
    end)

    send(pid, :queue_expire)
    assert %{"result" => %{"status" => "expired"}} = status(pid, "expiring")
    refute Map.has_key?(record(owner).operations["expiring"].job, :args)
    assert %{"result" => %{"status" => "expired"}} = enqueue(pid, "expiring")
    visible(pid, true)
    refute_receive {:out, %{"type" => "command"}}, 20
  end

  test "scheduled expiry removes source even when nobody polls" do
    {pid, owner, _} = room()
    # Exercise the production timer at unit-test speed; the public schema still
    # enforces a minimum of 60 seconds.
    short = Map.put(args("timer"), "expiresInSeconds", 1)

    assert %{"result" => %{"status" => "queued"}} =
             Session.call(pid, {:invoke, "queue_component", short})

    Process.sleep(1100)
    op = record(owner).operations["timer"]
    assert op.result["result"]["status"] == "expired"
    refute Map.has_key?(op.job, :args)
  end

  test "restart prunes expired queued payloads before any browser attaches" do
    {pid, owner, _} = room()
    enqueue(pid, "old")
    stored = record(owner) |> put_in([:operations, "old", :job, :expires], Queue.wall_now() - 1)
    :ok = Store.put(stored.id, stored)
    next = restart(pid, owner)
    assert %{"result" => %{"status" => "expired"}} = status(next, "old")
    refute Map.has_key?(record(owner).operations["old"].job, :args)
  end

  test "queue has count and byte limits and cancellation frees payload capacity" do
    {pid, owner, _} = room()
    for i <- 1..10, do: assert(%{"result" => %{"status" => "queued"}} = enqueue(pid, "q#{i}"))
    assert %{"error" => %{"code" => "capacity"}} = enqueue(pid, "overflow")

    assert %{"result" => %{"status" => "canceled"}} =
             Session.call(pid, {:invoke, "cancel_operation", %{"operationID" => "q1"}})

    refute Map.has_key?(record(owner).operations["q1"].job, :args)
    assert %{"result" => %{"status" => "queued"}} = enqueue(pid, "replacement")
    {other, _, _} = room()
    large = Map.put(args("large"), "source", String.duplicate("x", 240_000))

    for i <- 1..4,
        do:
          assert(
            %{"ok" => true} =
              Session.call(
                other,
                {:invoke, "queue_component", Map.put(large, "operationID", "big#{i}")}
              )
          )

    assert %{"error" => %{"code" => "capacity"}} =
             Session.call(other, {:invoke, "queue_component", large})
  end

  test "restart after dispatch never replays uncertain code" do
    {pid, owner, _} = room()
    visible(pid, true)
    enqueue(pid, "uncertain")
    assert_receive {:out, %{"type" => "command"}}, 500
    next = restart(pid, owner)
    :ok = Session.call(next, {:attach, self()})
    visible(next, true)
    assert %{"result" => %{"status" => "unknown_outcome"}} = status(next, "uncertain")
    refute_receive {:out, %{"type" => "command"}}, 20
    refute Map.has_key?(record(owner).operations["uncertain"].job, :args)
  end

  test "a pre-execution refusal can defer; failed browser validation cannot" do
    {pid, _, _} = room()
    visible(pid, true)
    enqueue(pid, "defer")
    assert_receive {:out, %{"type" => "command", "id" => id}}, 500
    GenServer.cast(pid, {:ack, self(), %{"id" => id, "deferred" => true}})
    assert %{"result" => %{"status" => "queued"}} = status(pid, "defer")
    refute_receive {:out, %{"type" => "command"}}, 20
    visible(pid, true)
    assert_receive {:out, %{"type" => "command", "id" => next}}, 500

    GenServer.cast(
      pid,
      {:ack, self(),
       %{"id" => next, "error" => %{"code" => "conflict", "message" => "Revision changed"}}}
    )

    assert %{
             "result" => %{
               "status" => "failed",
               "outcome" => %{"error" => %{"code" => "conflict"}}
             }
           } = status(pid, "defer")

    visible(pid, false)

    assert %{"error" => %{"code" => "background"}} =
             Session.call(
               pid,
               {:invoke, "execute_script", %{"operationID" => "script", "expectedRevision" => 0}}
             )
  end

  test "disconnect deletes queued source and revokes agent access" do
    {pid, owner, grant} = room()
    enqueue(pid, "discard")
    assert %{"ok" => true} = Session.call(pid, :revoke)
    assert record(owner) == nil
    assert Index.lookup(:agent, grant["controlToken"]) == nil
  end
end
