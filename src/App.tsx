import { WorkspaceViewHost } from "@/features/workspace/WorkspaceViewHost";
import { AppToaster } from "@/components/AppToaster";
import { LiveRegion } from "@/components/a11y/LiveRegion";
import { CloseSaveFailureDialog } from "@/components/CloseSaveFailureDialog";
import { ApplicationDialogs } from "@/components/ApplicationDialogs";
import { LifecycleStatus } from "@/application/lifecycle/LifecycleStatus";
import { useRuntimeCapabilities } from "@/runtime/runtimeCapabilitiesContext";
import { ApplicationBootstrapHost } from "@/application/bootstrap/ApplicationBootstrapHost";

// Root composition remains deliberately thin.
function App() {
  const runtimeCapabilities = useRuntimeCapabilities();

  return (
    <>
      <ApplicationBootstrapHost
        runtimeCapabilities={runtimeCapabilities}
        renderCloseFailureDialog={(dialogProps) => (
          <CloseSaveFailureDialog {...dialogProps} />
        )}
      />
      <AppToaster />
      <LiveRegion />
      <LifecycleStatus />
      <WorkspaceViewHost />
      <ApplicationDialogs />
    </>
  );
}

export default App;
