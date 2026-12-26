import { render, screen } from "@testing-library/react";
import { it } from "vitest";
import { App } from "../src/App";

it("renders", () => {
  render(<App />);
  screen.getByText("Hi!");
});
