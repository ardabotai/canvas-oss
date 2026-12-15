FROM elixir:1.18.4-otp-27-slim AS development
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates && rm -rf /var/lib/apt/lists/*
RUN mix local.hex --force && mix local.rebar --force
WORKDIR /app

FROM development AS build
ENV MIX_ENV=prod
COPY mix.exs mix.lock ./
RUN mix deps.get --only prod
COPY config ./config
COPY lib ./lib
RUN mix compile --warnings-as-errors && mix release

FROM elixir:1.18.4-otp-27-slim AS runtime
ENV HOST=0.0.0.0 NOVA_CONNECTION_PORT=4001
WORKDIR /app
COPY --from=build /app/_build/prod/rel/nova_connections ./
RUN mkdir -p /var/lib/nova && chown nobody:nogroup /var/lib/nova
USER nobody
EXPOSE 4001
CMD ["/app/bin/nova_connections", "start"]
