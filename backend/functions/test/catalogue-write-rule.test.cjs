const test = require('node:test');
const assert = require('node:assert/strict');
const { canManageMenu, STAFF_ROLES } = require('../lib/shared/roles');

test('all roles with Menu Admin access can edit; owner cannot be locked out', () => {
  for (const role of STAFF_ROLES) {
    assert.equal(canManageMenu({ moduleAccess: { inventory: [role] } }, role), true, role);
    assert.equal(canManageMenu({ moduleAccess: { inventory: [] } }, role), role === 'owner', role);
  }
  assert.equal(canManageMenu({ moduleAccess: { inventory: ['unknown'] } }, 'unknown'), false);
});

test('unchanged Menu Admin defaults grant editing to the roles that can open it', () => {
  for (const role of STAFF_ROLES) {
    assert.equal(canManageMenu({}, role), ['owner', 'manager', 'store_manager', 'supervisor'].includes(role), role);
  }
});

const { duplicateNameRefusal } = require('../lib/modules/catalogue/write-rule');

// 16 Nov: Tusker could not be found on the Stock screen, so a second
// "TUSKER LAGER BOTTLE 500ML" was added unpriced and deliveries went onto it.
test('a new item that is an existing one under another spelling is refused, naming it', () => {
  const catalogue = [
    { id: 'tusker', name: 'TUSKER LAGER BOTTLE 500ML', isActive: true },
    { id: 'gordons-old', name: 'GORDONS LONDON DRY GIN 750ML (STOCK OF 22/05/26)', isActive: false, retiredAt: 1 },
  ];
  assert.match(duplicateNameRefusal(catalogue, 'Tusker Lager Bottle 500 ml'), /TUSKER LAGER BOTTLE 500ML/);
  assert.match(duplicateNameRefusal(catalogue, 'tusker bottle 500ml'), /already exists/);
  // A can is a different product from a bottle.
  assert.equal(duplicateNameRefusal(catalogue, 'Tusker Lager Can 500ml'), null);
  assert.equal(duplicateNameRefusal(catalogue, 'Gordons London Dry Gin 750ml'), null);
});
