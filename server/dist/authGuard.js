import { authContextFromRequest, mediaTicketContext } from './auth.js';
/**
 * Bearer-token guard for /api.
 *
 * Everything except login, gateway webhooks and public metadata needs a token.
 * URL-based media reads (avatar proxy, attachment/status downloads) may instead
 * carry a short-lived media ticket, because <img>/<a> cannot set headers. The
 * long-lived session token is never accepted from the query string.
 */
export function registerAuthGuard(app) {
    app.addHook('preHandler', async (req, reply) => {
        const url = req.raw.url ?? '';
        if (!url.startsWith('/api/'))
            return;
        if (url.startsWith('/api/auth/login') ||
            url.startsWith('/api/webhooks/') ||
            url.startsWith('/api/public-config') ||
            url.startsWith('/api/version')) {
            return;
        }
        const pathname = url.split('?')[0];
        const ticket = req.query?.ticket;
        const ticketAllowed = pathname === '/api/avatar' ||
            pathname === '/api/media-ticket' ||
            /^\/api\/messages\/[^/]+\/media$/.test(pathname) ||
            /^\/api\/status\/[^/]+\/media$/.test(pathname);
        const ticketContext = ticketAllowed ? mediaTicketContext(typeof ticket === 'string' ? ticket : undefined) : null;
        if (ticketContext)
            req.mediaTicketContext = ticketContext;
        if (!ticketContext && !authContextFromRequest(req.headers)) {
            return reply.code(401).send({ error: 'unauthorized' });
        }
    });
}
