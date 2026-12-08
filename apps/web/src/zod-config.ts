import { z } from 'zod';

// Zod tries `new Function` to see whether it can compile schemas. `script-src 'self'` blocks that
// and reports it, so it is turned off. Imported first, because schemas read it when they are made.
z.config({ jitless: true });
