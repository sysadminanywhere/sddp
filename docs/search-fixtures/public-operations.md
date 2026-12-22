# Public engineering operations

This corpus contains paraphrased operational notes from public documentation. It represents an engineering support desk with mixed English and Russian queries.

## Deployment rollback

Revert a Kubernetes Deployment to a previous Pod template with kubectl rollout undo. Supply --to-revision to target a specific saved revision. Then inspect rollout status. Scaling alone does not create a revision. [Kubernetes](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#rolling-back-a-deployment)

## Deployment progress

Query the progress of a Kubernetes Deployment with kubectl rollout status. A Deployment can report a ProgressDeadlineExceeded condition if its rollout stalls beyond progressDeadlineSeconds. Kubernetes reports the condition so automation can decide how to respond. [Kubernetes](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#failed-deployment)

## Deployment revision retention

The revisionHistoryLimit setting controls the number of old ReplicaSets kept for a Deployment. A discarded revision is unavailable for rollback. [Kubernetes](https://kubernetes.io/docs/concepts/workloads/controllers/deployment/#clean-up-policy)

## Database readiness for Compose

Compose normally waits for a dependency container to run, which can occur before PostgreSQL accepts connections. Configure a healthcheck using pg_isready and set the dependent application's depends_on condition to service_healthy. [Docker](https://docs.docker.com/compose/how-tos/startup-order/#control-startup)

## Restart Compose dependents

Use restart: true on a Compose depends_on entry to restart the dependent service when an explicit Compose operation restarts or updates its dependency. This helps applications reconnect after a controlled database restart. [Docker](https://docs.docker.com/compose/how-tos/startup-order/#example)

## Compose shutdown order

Compose normally stops and removes services in dependency order. A web service depending on a database and cache is removed before those dependencies. [Docker](https://docs.docker.com/compose/how-tos/startup-order/#control-shutdown)

## Restore a PostgreSQL archive

Use pg_restore to load a custom-format pg_dump archive. Pass -d with the destination database to run the restore against it. Omitting -d instead produces SQL output. [PostgreSQL](https://www.postgresql.org/docs/18/app-pgrestore.html)

## Inspect PostgreSQL archive contents

Use pg_restore --list to print an archive's table of contents. Edit the resulting list and pass it with --use-list to limit or reorder the restore operations. [PostgreSQL](https://www.postgresql.org/docs/18/app-pgrestore.html)

## Fail fast on PostgreSQL restore errors

Use pg_restore --exit-on-error to stop when a SQL command fails. By default pg_restore can continue and report the total error count at the end. [PostgreSQL](https://www.postgresql.org/docs/18/app-pgrestore.html)

## Scheduled GitHub workflow delays

A GitHub Actions cron run may be delayed during high load or dropped if the queue is overloaded. Move busy top-of-hour schedules to another minute to reduce the likelihood of delays. [GitHub](https://docs.github.com/en/actions/how-tos/troubleshoot-workflows#scheduled-workflows-running-at-unexpected-times)

## Default branch for scheduled GitHub workflows

A schedule is triggered only if the workflow file is present on the repository's default branch. The workflow runs on the latest revision of that branch. [GitHub](https://docs.github.com/en/actions/reference/workflows-and-actions/events-that-trigger-workflows#schedule)

## Scheduled workflow actor

A scheduled workflow can stop if its associated GitHub actor is suspended or removed. An authorized contributor can commit a change to the cron expression to associate the schedule with an active actor. [GitHub](https://docs.github.com/en/actions/how-tos/troubleshoot-workflows#scheduled-workflow-stopped-running)
