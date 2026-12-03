import { Hono } from 'hono';
import { routes } from './routes/index.js';
import { client } from './middleware/client.js';
import mountSecurity from './middleware/security.js';
import { handleNotFound, handleError } from './error-page.js';
import './logging.js';

const app = new Hono();

app.onError(handleError);
app.notFound(handleNotFound);

app.use(client);
mountSecurity(app);

app.route('/', routes);

export default app;
