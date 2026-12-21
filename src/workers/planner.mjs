export async function plannerWorker(input, log) {
  await log("planner.started", { task: input.task });

  const tasks = [
    {
      name: "repository_inspection",
      description: "Inspect the target repository and identify relevant files."
    },
    {
      name: "work_review",
      description: "Review the proposed work and record the result."
    }
  ];

  await log("planner.completed", { taskCount: tasks.length });
  return { tasks };
}
