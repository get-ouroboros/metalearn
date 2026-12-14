// Test doubles for embedders: `startMetalearn({ createTutor: (o) => new FakeTutor(o) })` answers "ok" without starting a CLI.

export { FakeTutor } from "@get-ouroboros/metalearn-core/testing";
