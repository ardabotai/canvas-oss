import Config
config :nova_connections, serve: config_env() != :test
config :logger, level: :warning
