# Notifications

Push and email to customers about their appointments.

## Where

- `src/notifications/`: what is sent and when. `src/jobs/reminders.ts`: the timer.

## Decisions

- Nothing is sent between 22:00 and 07:00 (the owner, 03/11/2026).

## Traps

- A retried job sends again unless the send is recorded first (as of 05/11/2026).

## How to check

- `pnpm test notifications`, then one real reminder to the test account.
