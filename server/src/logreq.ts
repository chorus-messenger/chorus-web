import type { FastifyInstance } from 'fastify';

// Request-Log ohne URL: Chat-IDs im Pfad enthalten Adressen und Telefonnummern. Geloggt wird nur das Routen-Template (ohne Query)
export const logReq = (req: any) => ({ method: req.method, url: typeof req.routeOptions?.url === 'string' ? req.routeOptions.url : '[redacted]', host: req.host, remoteAddress: req.ip, remotePort: req.socket?.remotePort });

/** Logger-Optionen für Fastify: Level, Ausgabe und der URL-freie Request-Serializer */
export function loggerOptions(stream: { write(line: string): void }, level: string) {
  return { level, stream, serializers: { req: logReq } };
}

/** 404-Handler ohne Log: Fastify würde sonst „Route GET:/pfad not found“ mit dem vollen Pfad loggen */
export function quietNotFound(app: FastifyInstance) {
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: 'Nicht gefunden' }));
}
