# Wraps open-supermarkets (https://github.com/abracadabra50/uk-grocery-cli).
# Pinned to a reviewed commit so an upstream change can't alter behaviour silently.
FROM node:24-slim

ARG OPEN_SUPERMARKETS_REF=6140a9ed64416d836367faac242c7891fa96dee9

# Playwright is a dependency of the tool but this add-on never launches a browser.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

WORKDIR /app
RUN node -e "fetch('https://codeload.github.com/abracadabra50/uk-grocery-cli/tar.gz/' + process.argv[1]).then(async r => { if (!r.ok) throw new Error('download failed: ' + r.status); require('fs').writeFileSync('/tmp/src.tgz', Buffer.from(await r.arrayBuffer())); })" "$OPEN_SUPERMARKETS_REF" \
 && tar xzf /tmp/src.tgz --strip-components=1 \
 && rm /tmp/src.tgz \
 && npm ci \
 && npm run build \
 && npm prune --omit=dev

COPY run.sh /run.sh
RUN chmod +x /run.sh

CMD ["/run.sh"]
