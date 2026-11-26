import { getArtifacts, getProjects, getSessions, getStatus } from "@/lib/api"

export const statusQuery = { queryKey: ["host-status"], queryFn: getStatus, refetchInterval: 5_000 }
export const sessionsQuery = { queryKey: ["sessions"], queryFn: getSessions, refetchInterval: 5_000 }
export const projectsQuery = {
  queryKey: ["projects", "with-permissions"],
  queryFn: async () => {
    const result = await getProjects()
    const queryPermission = result.projects.some((project) => project.sourceOwner === "browser")
      ? (await import("@/lib/project-source")).queryProjectBindingPermission
      : null
    return {
      projects: await Promise.all(result.projects.map(async (project) => ({
        ...project,
        permission: project.sourceOwner === "browser" ? await queryPermission!(project.bindingId) : project.sourceOwner,
      }))),
    }
  },
}
export const artifactsQuery = { queryKey: ["artifacts"], queryFn: getArtifacts }
