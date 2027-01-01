// Three reads from an outside service. None of them tries again when a request fails.
const BASE = "https://api.example.invalid";

export async function fetchUsers(): Promise<unknown> {
  const response = await fetch(`${BASE}/users`);
  return response.json();
}

export async function fetchInvoices(): Promise<unknown> {
  const response = await fetch(`${BASE}/invoices`);
  return response.json();
}

export async function fetchReports(): Promise<unknown> {
  const response = await fetch(`${BASE}/reports`);
  return response.json();
}
