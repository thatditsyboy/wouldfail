import { charge } from "../src/billing";
vi.mock("../src/db");
test("c", () => expect(charge(1)).toBe(1));
