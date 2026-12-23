# Changelog

## [Unreleased]

- Retrying a failed Send SMS step no longer sends an SMS again to numbers that kwtSMS already accepted; a retry sends only the rest.
- When kwtSMS does not confirm a send, the error says that the SMS may already be sent, and a retry does not send it again.
- When a later batch fails, the error says how many numbers were already accepted.
- Lists of more than 200 numbers are sent with a short pause between batches.
- The piece shows its logo again.

## [0.1.0] - 2026-11-17

- First release as a community piece on npm: Send SMS, Get Balance, Validate Numbers and Message Status.
