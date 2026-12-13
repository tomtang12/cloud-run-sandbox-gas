# cad-flow on Cloud Run: Node 22 + XState flow + JSCAD + json-rules-engine + compiled importer (+ CadCraft for DWG).
# Build context = cad_flow/.   vendor/cadcraft = a copy of @getcadcraft/mcp (deploy.sh copies it; without it the
# image still serves DXF, and DWG input answers 422 E_CONVERTER_MISSING).
FROM node:22-slim
WORKDIR /app
ENV NODE_ENV=production PORT=8080
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force
# least-changed first: vendor (CadCraft 73 MB) stays a cached layer when only src/ or rules/ change
COPY vendor ./vendor
COPY rules ./rules
COPY src ./src
USER node
EXPOSE 8080
CMD ["node", "src/server.mjs"]
