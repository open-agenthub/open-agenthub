// What a share dialog says about a person found for a typed email address (docs/confirmed-addresses.md).
// Calm on purpose: with a provider that never says whether an address is confirmed, it shows each time.
export const foundByText = foundBy => foundBy === 'name'
  ? 'Found by name, not by this email address. Check the username.'
  : 'Found by email address. Check the name.'
