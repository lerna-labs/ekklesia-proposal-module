---
"proposal-module-server": patch
---

Reword the message returned with `503` and the code `PROVIDER_UNAVAILABLE` when a transaction cannot be verified because the chain data provider is unavailable. It now reads "Unable to verify the transaction right now. Please retry shortly." instead of naming a treasury donation.

Reword the budget2026 validation message returned when a proposal goes live without a transaction hash. It now reads "A transaction hash is required to submit" instead of "Treasury donation verification hash is required to submit".
