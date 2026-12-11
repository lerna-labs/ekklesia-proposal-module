import { z } from "zod";

// The pages run under a Content-Security-Policy without eval, so keep zod from probing it.
z.config({ jitless: true });
