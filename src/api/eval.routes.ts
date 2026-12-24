import crypto from 'node:crypto';
import { Router } from 'express';
import { config } from '../config.js';
import { EvalTokenBodySchema } from '../core/schemas.js';
import { createUser, issueToken } from '../core/users.js';
import { normalizeDiet, normalizeAllergens } from '../core/guardrails.js';

/**
 * POST /api/eval/token
 * Body: { "diet": "veg" | "jain" | "eggetarian" | "nonveg", "allergens": [...], "city": "...", "budget": 500 }
 * Creates a FRESH user with that profile and returns { "token": "..." } — usable as the MCP bearer token
 * (and as the Genie chat / commerce API bearer token).
 */
export function createEvalRouter(): Router {
  const router = Router();

  router.post('/token', async (req, res) => {
    const parsed = EvalTokenBodySchema.safeParse(req.body ?? {});
    if (!parsed.success) {
      res.status(400).json({ ok: false, error: { code: 'VALIDATION_ERROR', message: 'Invalid eval profile payload.', details: parsed.error.issues } });
      return;
    }
    const body = parsed.data;
    let diet = 'nonveg' as 'veg' | 'jain' | 'eggetarian' | 'nonveg';
    if (body.diet !== undefined) {
      const d = normalizeDiet(body.diet);
      if (!d) {
        res.status(400).json({ ok: false, error: { code: 'INVALID_DIET', message: 'diet must be one of: veg, jain, eggetarian, nonveg.' } });
        return;
      }
      diet = d;
    }
    const allergens = normalizeAllergens(body.allergens ?? []);
    const user = await createUser({
      name: body.name?.trim() || 'Eval User',
      email: `eval+${crypto.randomUUID()}@twiggy.test`,
      city: body.city?.trim() || 'Bengaluru',
      address: body.address?.trim(),
      lat: body.lat,
      lng: body.lng,
      diet,
      allergens,
      budget: body.budget,
    });
    const token = await issueToken(user.id, 'eval', config.evalTokenTtlDays);
    res.status(200).json({
      token,
      user_id: user.id,
      profile: { diet: user.diet, allergens: user.allergens, city: user.city, budget: user.budget },
      expires_in_days: config.evalTokenTtlDays,
    });
  });

  return router;
}
