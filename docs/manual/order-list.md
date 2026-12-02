# Stock: Order list

More → Stock → Order list. Open lines grouped by supplier, each saying what it's for (a job, running low, a gap).

- **Ordered**: when the order is placed, with the expected date. The line goes amber and the jobs waiting on it show "on order".
- **In**: when it arrives, with the quantity. A partial stays on order for the rest. Stock received for a job marks that job's line as on hand.
- **Drop**: a line that shouldn't be ordered.
- **Add a line** for anything else.
- **Received and dropped** folds away at the bottom.

Christine runs the list. The factory can mark lines **In** as deliveries arrive.

**The job's steps tick themselves.** When the last line for a job is marked **Ordered**, the hub ticks that job's **Materials ordered**. When the last of it is marked **In** (or it all came from the shelf), it ticks **Materials in** and tells the factory. This only happens for jobs whose materials are loaded in the hub; it never unticks.
