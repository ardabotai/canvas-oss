import Config

if config_env() != :test do
  secret = System.fetch_env!("NOVA_CONTROL_SECRET")
  if byte_size(secret) < 32, do: raise("NOVA_CONTROL_SECRET must have at least 32 bytes")
  origin = System.fetch_env!("NOVA_PUBLIC_ORIGIN")
  uri = URI.parse(origin)

  unless uri.scheme == "https" or
           (uri.scheme == "http" and uri.host in ["localhost", "127.0.0.1"]),
         do: raise("NOVA_PUBLIC_ORIGIN must use HTTPS except on loopback")

  config :nova_connections,
    secret: secret,
    state_dir: System.get_env("NOVA_STATE_DIR"),
    origin: origin,
    port: String.to_integer(System.get_env("NOVA_CONNECTION_PORT", "4001")),
    ip: if(System.get_env("HOST") == "0.0.0.0", do: {0, 0, 0, 0}, else: {127, 0, 0, 1}),
    limits: [
      max_rooms: String.to_integer(System.get_env("NOVA_MAX_ROOMS", "128")),
      max_operations: String.to_integer(System.get_env("NOVA_MAX_OPERATIONS", "2000"))
    ]
end
