// =============================================================================
// Item (inventory) controller
// =============================================================================
// Covers BR-07, UC-04, FR-10. Mounted at /api/courts/:courtId/items, so every
// handler here works within the context of one specific court.

const Item = require('../models/Item');
const Court = require('../models/Court');
const { loadOwnedCourtOr403 } = require('../utils/courtOwnership');

/**
 * GET /api/courts/:courtId/items  (any logged-in user)
 * Read-only, no ownership check - Players need to see a court's inventory
 * too (BR-07: "Players can only purchase items that are available on a
 * specific court").
 */

async function listItems(req, res, next) {
  try {
    const { courtId } = req.params;
    const court = await Court.findCourtById(courtId);
    if (!court) {
      return res.status(404).json({ error: 'Court not found' });
    }

    const items = await Item.findItemsByCourt(courtId);
    // PR-21: the shop page opens by court id alone, so it needs the court's name.
    res.json({ court: { id: court.id, name: court.name, location: court.location }, items });
  } catch (error) {
    next(error);
  }
}

// PR-21: what the shop shows and charges must be sound before it is stored.
const MAX_QUANTITY = 2147483647;  // largest PostgreSQL INTEGER
const MAX_PRICE_PHP = 99999999.99; // largest NUMERIC(10, 2)
// Players' browsers load item photos, so an outside address would learn who
// visits the shop and when. Only files this app serves itself are accepted.
const OWN_PHOTO = /^\/uploads\/[A-Za-z0-9_-][A-Za-z0-9._-]*$/;

/** The first problem with the given fields, or null. Fields left out are not checked. */
function findInvalidField({ photoUrl, quantity, pricePhp }) {
  if (pricePhp != null && !(typeof pricePhp === 'number' && pricePhp >= 0 && pricePhp <= MAX_PRICE_PHP)) {
    return `pricePhp must be a number from 0 to ${MAX_PRICE_PHP}`;
  }
  if (quantity != null && !(Number.isInteger(quantity) && quantity >= 0 && quantity <= MAX_QUANTITY)) {
    return `quantity must be a whole number from 0 to ${MAX_QUANTITY}`;
  }
  if (photoUrl != null && photoUrl !== '' && !(typeof photoUrl === 'string' && OWN_PHOTO.test(photoUrl))) {
    return 'photoUrl must be a photo uploaded to this app';
  }
  return null;
}

/**
 * POST /api/courts/:courtId/items  (admin, must own the court)
 */

async function createItem(req, res, next) {
  try {
    const court = await loadOwnedCourtOr403(req, res);
    if (!court) return;

    const { name, details, photoUrl, quantity, pricePhp } = req.body;
    if (!name || pricePhp == null) {
      return res.status(400).json({ error: 'name and pricePhp are required' });
    }
    const invalid = findInvalidField(req.body);
    if (invalid) return res.status(400).json({ error: invalid });

    const item = await Item.createItem({
      courtId: court.id,
      name,
      details: details || null,
      photoUrl: photoUrl || null,
      quantity: quantity ?? 0,
      pricePhp,
    });
    res.status(201).json({ item });
  } catch (error) {
    next(error);
  }
}

/**
 * PATCH /api/courts/:courtId/items/:itemId  (admin, must own the court)
 * Used for both editing item details and updating quantity (UC-04).
 */

async function updateItem(req, res, next) {
  try {
    const court = await loadOwnedCourtOr403(req, res);
    if (!court) return;

    const { itemId } = req.params;
    const existing = await Item.findItemById(itemId);
    if (!existing || existing.court_id !== court.id) {
      return res.status(404).json({ error: 'Item not found on this court' });
    }

    const invalid = findInvalidField(req.body);
    if (invalid) return res.status(400).json({ error: invalid });

    const { name, details, photoUrl, quantity, pricePhp } = req.body;
    const item = await Item.updateItem(itemId, { name, details, photoUrl, quantity, pricePhp });
    res.json({ item });
  } catch (error) {
    next(error);
  }
}

/**
 * DELETE /api/courts/:courtId/items/:itemId  (admin, must own the court)
 */

async function deleteItem(req, res, next) {
  try {
    const court = await loadOwnedCourtOr403(req, res);
    if (!court) return;

    const { itemId } = req.params;
    const existing = await Item.findItemById(itemId);
    if (!existing || existing.court_id !== court.id) {
      return res.status(404).json({ error: 'Item not found on this court' });
    }

    await Item.deleteItem(itemId);
    res.status(204).send();
  } catch (error) {
    // PR-20: order_items.item_id is ON DELETE RESTRICT. Relying on the key,
    // not on a prior lookup, also covers an order placed at this very moment.
    if (error.code === '23503') {
      return res.status(409).json({ error: 'This item has been ordered and cannot be deleted; set its quantity to 0' });
    }
    next(error);
  }
}

module.exports = { listItems, createItem, updateItem, deleteItem };
