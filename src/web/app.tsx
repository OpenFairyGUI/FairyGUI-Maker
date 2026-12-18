import {
  createRootRoute,
  createRoute,
  createRouter,
  lazyRouteComponent,
} from "@tanstack/react-router"
import { Suspense, lazy } from "react"

import { ViewerLoading } from "@/components/workbench"
import { FeatureRouteError, WorkbenchLayout } from "@/layout"

const DashboardPage = lazyRouteComponent(() => import("@/dashboard"), "DashboardPage")
const ViewerPage = lazyRouteComponent(() => import("@/project-viewer"), "ViewerPage")
const ProjectViewerPage = lazyRouteComponent(() => import("@/project-viewer"), "ProjectViewerPage")
const PlayerPage = lazyRouteComponent(() => import("@/artifact-player"), "PlayerPage")
const ArtifactPlayerPage = lazyRouteComponent(() => import("@/artifact-player"), "ArtifactPlayerPage")
const AssetManagerPage = lazyRouteComponent(() => import("@/asset-manager"), "AssetManagerPage")
const ProjectAssetManagerPage = lazyRouteComponent(() => import("@/asset-manager"), "ProjectAssetManagerPage")
const VisualBaselinesPage = lazyRouteComponent(() => import("@/visual-baselines"), "VisualBaselinesPage")
const DesignImportPage = lazyRouteComponent(() => import("@/design-import"), "DesignImportPage")
const ImportDraftPage = lazyRouteComponent(() => import("@/design-import"), "ImportDraftPage")
const LazyProjectViewer = lazy(() => import("@/project-viewer").then((module) => ({ default: module.ProjectViewer })))

const rootRoute = createRootRoute({ component: WorkbenchLayout })
const dashboardRoute = createRoute({ getParentRoute: () => rootRoute, path: "/", component: DashboardPage })
const viewerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/viewer", component: ViewerPage })
const playerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/player", component: PlayerPage })
const assetManagerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/asset-manager", component: AssetManagerPage })
const visualBaselinesRoute = createRoute({ getParentRoute: () => rootRoute, path: "/visual-baselines", component: VisualBaselinesPage })
const designImportRoute = createRoute({ getParentRoute: () => rootRoute, path: "/design-import", component: DesignImportPage })
const artifactPlayerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/artifacts/$artifactId/player", component: ArtifactPlayerPage })
const projectViewerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/projects/$projectId/viewer", component: ProjectViewerPage })
const projectAssetManagerRoute = createRoute({ getParentRoute: () => rootRoute, path: "/projects/$projectId/assets", component: ProjectAssetManagerPage })
const importDraftRoute = createRoute({ getParentRoute: () => rootRoute, path: "/imports/$draftId", component: ImportDraftRoutePage })
const routeTree = rootRoute.addChildren([dashboardRoute, viewerRoute, playerRoute, assetManagerRoute, visualBaselinesRoute, designImportRoute, artifactPlayerRoute, projectViewerRoute, projectAssetManagerRoute, importDraftRoute])

function ImportDraftRoutePage() {
  const { draftId } = importDraftRoute.useParams()
  return (
    <ImportDraftPage
      draftId={draftId}
      renderPreview={(project, onCapture) => (
        <Suspense fallback={<ViewerLoading message="正在加载 Viewer…" compact />}>
          <LazyProjectViewer project={project} compact onCapture={onCapture} />
        </Suspense>
      )}
    />
  )
}

export const router = createRouter({
  routeTree,
  defaultPreload: "intent",
  defaultPendingComponent: () => <ViewerLoading message="正在加载功能页面…" />,
  defaultErrorComponent: FeatureRouteError,
})

declare module "@tanstack/react-router" {
  interface Register {
    router: typeof router
  }
}
