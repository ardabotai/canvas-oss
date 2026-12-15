defmodule NovaConnections.MixProject do
  use Mix.Project

  def project do
    [
      app: :nova_connections,
      version: "0.1.0",
      elixir: "~> 1.18",
      start_permanent: Mix.env() == :prod,
      deps: [{:bandit, "~> 1.14"}, {:websock_adapter, "~> 0.6"}, {:jason, "~> 1.4"}]
    ]
  end

  def application do
    [extra_applications: [:logger, :crypto], mod: {NovaConnections.Application, []}]
  end
end
