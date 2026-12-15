defmodule NovaConnections.Queue do
  # Payloads are bounded separately from the existing bounded deduplication receipts.
  def wall_now, do: System.system_time(:millisecond)

  def waiting(operations) do
    operations
    |> Enum.filter(fn {_, op} -> get_in(op, [:result, "result", "status"]) == "queued" end)
    |> Enum.sort_by(fn {_, op} -> op.job.order end)
  end

  def capacity?(operations, args) do
    jobs = for {_, %{job: %{args: args}}} <- operations, do: args

    length(jobs) < 10 and
      Enum.reduce([args | jobs], 0, &(byte_size(Jason.encode!(&1)) + &2)) <= 1_000_000
  end

  def new(args, fingerprint, order) do
    {options, command} = Map.split(args, ["action", "expiresInSeconds"])
    expires = wall_now() + Map.get(options, "expiresInSeconds", 3600) * 1000
    name = if options["action"] == "create", do: "create_component", else: "update_component"

    op = %{
      fingerprint: fingerprint,
      result: nil,
      job: %{name: name, args: command, expires: expires, order: order}
    }

    status(op, "queued")
  end

  def status(op, status, outcome \\ nil) do
    metadata =
      case op.result do
        %{"result" => metadata} -> metadata
        _ -> %{"operationID" => op.job.args["operationID"], "expiresAt" => op.job.expires}
      end

    result = metadata |> Map.put("status", status) |> Map.delete("outcome")
    result = if outcome, do: Map.put(result, "outcome", outcome), else: result
    job = if status in ["queued", "applying"], do: op.job, else: Map.delete(op.job, :args)
    %{op | job: job, result: %{"ok" => true, "result" => result}}
  end

  def complete(%{job: _} = op, outcome) do
    status =
      cond do
        outcome["ok"] ->
          "rendered"

        get_in(outcome, ["error", "code"]) in ["unknown_outcome", "invalid_receipt"] ->
          "unknown_outcome"

        true ->
          "failed"
      end

    status(op, status, outcome)
  end

  def complete(op, outcome), do: %{op | result: outcome}

  def durable(%{job: _, result: %{"result" => %{"status" => "applying"}}} = op),
    do: complete(op, NovaConnections.Session.unknown())

  def durable(%{result: nil} = op), do: %{op | result: NovaConnections.Session.unknown()}
  def durable(op), do: op

  def expire(operations) do
    Map.new(operations, fn {key, op} ->
      if get_in(op, [:result, "result", "status"]) == "queued" and op.job.expires <= wall_now(),
        do: {key, status(op, "expired")},
        else: {key, op}
    end)
  end
end
