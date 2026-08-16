import { createMockProvider } from "./provider.js";

const name = process.env.MOCK_NAME ?? "mock-a";
const maxOk = process.env.MOCK_MAX_OK ? Number(process.env.MOCK_MAX_OK) : undefined;

const handle = await createMockProvider({
  name,
  modelId: `${name}/model`,
  maxOk,
});

console.log(`mock provider "${name}" listening at ${handle.url}`);
console.log(maxOk !== undefined ? `will rate-limit (429) after ${maxOk} requests` : "no rate limit");
