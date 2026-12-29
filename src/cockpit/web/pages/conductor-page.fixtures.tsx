import { render, screen, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps, ReactElement } from "react";
import { ConductorPage as Page } from "./ConductorPage";

export const activityName = "Reading activity";

// Leave unrelated local clients and the plan view out unless the test supplies a loader.
export function ConductorPage(props: ComponentProps<typeof Page>) {
  return (
    <Page loadGrok={null} loadAntigravity={null} loadCodex={null} loadPlan={null} {...props} />
  );
}

export function renderPage(page: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={client}>{page}</QueryClientProvider>);
}

export const findBalance = async (text: string) => {
  const section = await screen.findByRole("region", { name: "Subscription capacity" });
  return within(section).findByText(text);
};
