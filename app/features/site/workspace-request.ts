import { createContext, useContext } from "react";
export const WorkspaceRequest = createContext<typeof fetch>((input, init) =>
  fetch(input, init),
);
export const useWorkspaceRequest = () => useContext(WorkspaceRequest);
