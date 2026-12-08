# The brain as a container: builds the TypeScript server and runs it on port 8787.
FROM node:20-bookworm-slim
WORKDIR /app

RUN apt-get update \
 && apt-get install -y --no-install-recommends gosu \
 && rm -rf /var/lib/apt/lists/*

COPY package.json package-lock.json* ./
RUN npm ci --no-audit --no-fund

COPY tsconfig.json tsconfig.server.json ./
COPY server ./server
RUN npm run build

# The browser body (docs/browser-body.md), served at /.
COPY public ./public

# Your readings (PDFs named "Author Year - Title.pdf") and any past-session notes.
COPY ["Class Texts", "./Class Texts"]
COPY ["Class Transcripts", "./Class Transcripts"]

RUN mkdir -p /app/data /data && chown -R node:node /app /data
COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

ENV NODE_ENV=production
ENV PORT=8787
# Inside a container the brain listens on every interface; who can reach it is decided by how
# the port is published (`docker run -p 127.0.0.1:8787:8787` keeps it to this computer).
ENV KAIROS_HOST=0.0.0.0
EXPOSE 8787
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "dist-server/index.js"]
