# Wraps open-supermarkets (https://github.com/abracadabra50/uk-grocery-cli).
# Pinned to a reviewed commit so an upstream change can't alter behaviour silently.
FROM node:24-slim

ARG OPEN_SUPERMARKETS_REF=6140a9ed64416d836367faac242c7891fa96dee9

# Headless Chromium for the automatic Ocado login, shared by all users.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright

WORKDIR /app
RUN node -e "fetch('https://codeload.github.com/abracadabra50/uk-grocery-cli/tar.gz/' + process.argv[1]).then(async r => { if (!r.ok) throw new Error('download failed: ' + r.status); require('fs').writeFileSync('/tmp/src.tgz', Buffer.from(await r.arrayBuffer())); })" "$OPEN_SUPERMARKETS_REF" \
 && tar xzf /tmp/src.tgz --strip-components=1 \
 && rm /tmp/src.tgz \
 && PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 npm ci \
 && npm run build \
 && npm prune --omit=dev \
 && npx playwright install --with-deps --only-shell chromium \
 && rm -rf /var/lib/apt/lists/* /root/.npm

# Our server imports playwright from the upstream install.
COPY app /addon
RUN ln -s /app/node_modules /addon/node_modules

COPY run.sh /run.sh
RUN chmod +x /run.sh

CMD ["/run.sh"]
