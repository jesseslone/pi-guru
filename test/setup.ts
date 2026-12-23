import { afterEach } from "vitest";

// Tests that never wait keep the worker from answering the runner; after a minute of that the run fails.
afterEach(() => new Promise<void>((done) => setImmediate(done)));
