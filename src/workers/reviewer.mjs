export async function reviewerWorker(input, log) {
  await log("reviewer.started", { taskCount: input.tasks.length });

  const review = {
    approved: input.tasks.length > 0,
    taskCount: input.tasks.length,
    reviewedAt: new Date().toISOString(),
    note: "Local foundation review. External quality gates are not connected yet."
  };

  await log("reviewer.completed", review);
  return review;
}
