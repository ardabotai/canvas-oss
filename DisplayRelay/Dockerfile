FROM node:24-bookworm-slim
WORKDIR /app
COPY private-control.mjs private-control-bridge.mjs private-control-ui.mjs server.mjs forwarding.mjs principal.mjs rtc.mjs ice.mjs SKILL.md install.sh ./
RUN mkdir -p /var/lib/nova-display && chown node:node /var/lib/nova-display
USER node
ENV HOST=0.0.0.0 PORT=3050 NOVA_DISPLAY_STATE_DIR=/var/lib/nova-display
EXPOSE 3050
CMD ["node","server.mjs"]
