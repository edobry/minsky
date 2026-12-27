/**
 * Tests for session approval error handling (Updated for Task #358)
 *
 * Verifies that session approval correctly handles missing sessions
 * and provides clear error messages for the new approve-only workflow.
 */

import { describe, test, expect, beforeEach } from "bun:test";
import { approveSessionPr } from "./session-pr-approval-operations";
import { ResourceNotFoundError } from "../errors/index";
import { initializeConfiguration, CustomConfigFactory } from "../configuration";
import { PersistenceService } from "../persistence/service";
import type { PersistenceProvider } from "../persistence/types";
import { FakeSessionProvider } from "./fake-session-provider";

// Create mock persistence provider for testing that returns empty sessions
const mockPersistenceProvider = {
  capabilities: {
    sql: true,
    transactions: true,
    jsonb: false,
    vectorStorage: false,
    migrations: true,
  },
  getStorage: () => ({
    get: async () => ({ success: false }),
    save: async () => ({ success: true }),
    update: async () => ({ success: true }),
    delete: async () => ({ success: true }),
    search: async () => ({ success: true, data: [] }),
    readState: async () => ({ success: true, data: { sessions: [] } }),
    writeState: async () => ({ success: true }),
    getStorageLocation: () => "/mock/db",
    initialize: async () => true,
    close: async () => {},
  }),
  initialize: async () => {},
  close: async () => {},
  getConnectionInfo: () => "Mock provider",
  getCapabilities: () => ({
    sql: true,
    transactions: true,
    jsonb: false,
    vectorStorage: false,
    migrations: true,
  }),
} as unknown as PersistenceProvider;

describe("Session Approval Error Handling (Task #358 Updated)", () => {
  beforeEach(async () => {
    // Initialize configuration system for each test
    await initializeConfiguration(new CustomConfigFactory(), {
      workingDirectory: "/mock/workspace",
    });

    // Mock PersistenceService for session adapter requirements
    (PersistenceService as unknown as Record<string, unknown>).isInitialized = () => true;
    (PersistenceService as unknown as Record<string, unknown>).getProvider = () =>
      mockPersistenceProvider;
  });

  test("should handle task without session using mocked sessionDB", async () => {
    // Mock SessionDB to return no session for the task
    const mockSessionDB = {
      getSessionByTaskId: async () => null,
      getSession: async () => null,
    };

    // Task without session (using mocked sessionDB)
    const fake = new FakeSessionProvider();
    fake.getSessionByTaskId = mockSessionDB.getSessionByTaskId;
    fake.getSession = mockSessionDB.getSession;

    const error = await approveSessionPr(
      {
        task: "md#100", // Task without session
        json: false,
      },
      { sessionDB: fake }
    ).then(
      () => undefined,
      (reason: unknown) => reason
    );

    // Verify error message indicates missing session for task
    expect(error).toBeInstanceOf(ResourceNotFoundError);
    const notFound = error as ResourceNotFoundError;
    expect(notFound.message).toContain("No session found for task md#100");

    // Verify resource type indicates session problem
    expect(notFound.resourceType).toBe("session");
    expect(notFound.resourceId).toBe("md#100");
  });

  test("should require session ID or task ID", async () => {
    // No session ID or task ID provided
    const mockSessionDB = new FakeSessionProvider();
    await expect(
      approveSessionPr(
        {
          json: false,
          // No session or task provided
        },
        { sessionDB: mockSessionDB }
      )
    ).rejects.toThrow("No session detected. Please provide a session ID or task ID");
  });

  test("should provide clear error message for missing session", async () => {
    // Test that error messages are clear and concise for the new approve function
    const mockSessionDB = new FakeSessionProvider();
    const error = await approveSessionPr(
      {
        task: "md#9999",
        json: false,
      },
      { sessionDB: mockSessionDB }
    ).then(
      () => undefined,
      (reason: unknown) => reason
    );

    expect(error).toBeInstanceOf(ResourceNotFoundError);
    const notFound = error as ResourceNotFoundError;

    // Should indicate no session found for task
    expect(notFound.message).toContain("No session found for task md#9999");

    // Should be concise (not overly verbose)
    expect(notFound.message.split("\n").length).toBeLessThan(5); // Keep it simple

    // Should have correct resource type
    expect(notFound.resourceType).toBe("session");
    expect(notFound.resourceId).toBe("md#9999");
  });
});
