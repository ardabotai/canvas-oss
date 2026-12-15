defmodule NovaConnections.Application do
  use Application

  def start(_type, _args) do
    children = [
      {NovaConnections.Store, []},
      {NovaConnections.Index, Application.get_env(:nova_connections, :limits, [])},
      {DynamicSupervisor, name: NovaConnections.Sessions, strategy: :one_for_one},
      {NovaConnections.Restore, []}
    ]

    listeners =
      if Application.get_env(:nova_connections, :serve, true) do
        [
          {Bandit,
           plug: NovaConnections.Router,
           port: Application.fetch_env!(:nova_connections, :port),
           ip: Application.fetch_env!(:nova_connections, :ip),
           http_options: [log_protocol_errors: false]}
        ]
      else
        []
      end

    # Restore credentials and durable receipts together before accepting traffic.
    Supervisor.start_link(children ++ listeners,
      strategy: :rest_for_one,
      name: NovaConnections.Supervisor
    )
  end
end
