/** @type {import('./$types').PageLoad} */
export async function load({ fetch }) {
  const policyNowMs = Date.now();
  const apiUrl = import.meta.env.VITE_API_URL || "/api/v0";
  const slugs = ["cardano-budget-2026", "cardano-budget-2027"];

  const votes = await Promise.all(
    slugs.map(async (slug) => {
      try {
        const res = await fetch(`${apiUrl}/votes/?slug=${slug}`);
        if (!res.ok) {
          return null;
        }
        const json = await res.json();
        return json.data?.[0] ?? null;
      } catch {
        return null;
      }
    }),
  );
  return { votes: votes.filter(Boolean), policyNowMs };
}
