const { test } = require('node:test');
const assert = require('node:assert/strict');
const bcrypt = require('bcrypt');

// PR-137 / FR-01: existing users must still be able to log in after the
// bcrypt 5 -> 6 upgrade. The hash below is FIXED on purpose: it was produced
// before the upgrade, so comparing against it proves bcrypt 6 reads hashes
// that are already stored. Hashing a new value here would prove nothing about
// legacy compatibility.
const LEGACY_HASH = '$2b$10$abcdefghijklmnopqrstuuG7FOtjw/WVV63CDF6oGvxDGxeoW/4Y2';
const PASSWORD = 'PickleRick-compat-1';
const WRONG_PASSWORD = 'PickleRick-compat-wrong';

test('bcrypt.compare accepts the correct password for an existing hash', async () => {
    assert.equal(await bcrypt.compare(PASSWORD, LEGACY_HASH), true);
});

test('bcrypt.compare rejects a wrong password for an existing hash', async () => {
    assert.equal(await bcrypt.compare(WRONG_PASSWORD, LEGACY_HASH), false);
});

test('repeated comparisons give the same answers', async () => {
    for (let i = 0; i < 3; i += 1) {
        assert.equal(await bcrypt.compare(PASSWORD, LEGACY_HASH), true);
        assert.equal(await bcrypt.compare(WRONG_PASSWORD, LEGACY_HASH), false);
    }
});
