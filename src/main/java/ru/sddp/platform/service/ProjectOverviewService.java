package ru.sddp.platform.service;

import java.util.List;
import java.util.Map;
import java.util.UUID;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.stereotype.Service;
import ru.sddp.platform.api.CodegenModels.ArtifactRequest;

@Service
public class ProjectOverviewService {
    public record Summary(Map<String, Object> activeRfc, List<Map<String, Object>> builds,
                          List<Map<String, Object>> deliveries) {}

    private final JdbcTemplate db;
    private final EnvironmentService environments;

    public ProjectOverviewService(JdbcTemplate db, EnvironmentService environments) {
        this.db = db;
        this.environments = environments;
    }

    public void recordBuild(ArtifactRequest request) {
        String environment = environments.require(request.projectId(), request.environment()).getCode();
        db.update("""
            insert into project_build_history (project_id, environment, client_name, version)
            values (?, ?, ?, ?)
            """, request.projectId(), environment, request.clientName(), request.version());
    }

    public Summary summary(UUID projectId, String selectedEnvironment, boolean specifications, boolean reviews) {
        String environment = environments.require(projectId, selectedEnvironment).getCode();
        var builds = db.queryForList("""
            select client_name, version, completed_at from project_build_history
            where project_id = ? and environment = ?
            order by completed_at desc, id limit 5
            """, projectId, environment);
        var deliveries = reviews ? db.queryForList("""
            select s.id as specification_id, r.id as review_id, s.title, p.confirmed_at, a.kind, a.status
            from rfc_delivery_plans p
            join rfc_reviews r on r.id = p.review_id and r.project_id = p.project_id
            join specifications s on s.id = r.specification_id and s.project_id = r.project_id
            join rfc_delivery_actions a on a.plan_id = p.id
            where p.project_id = ? and r.environment = ? and p.confirmed_at is not null
            order by p.confirmed_at desc, p.id, a.action_no limit 5
            """, projectId, environment) : List.<Map<String, Object>>of();
        var active = reviews ? db.queryForList("""
            select s.id as specification_id, r.id as review_id, s.title, r.revision,
                case when r.applied_at is not null then 'DELIVERY' else r.status end as stage,
                (select count(*) from rfc_review_decisions d where d.review_id = r.id and d.accepted)
                    as accepted_decisions
            from rfc_reviews r
            join specifications s on s.id = r.specification_id and s.project_id = r.project_id
            where r.project_id = ? and r.environment = ? and r.revision = s.version
              and not exists (
                  select 1 from rfc_delivery_plans p
                  join rfc_delivery_actions a on a.plan_id = p.id
                  where p.review_id = r.id and p.confirmed_at is not null
                  group by p.id
                  having bool_and(a.status in ('SUCCEEDED', 'SKIPPED'))
              )
            order by r.submitted_at desc, r.id limit 1
            """, projectId, environment).stream().findFirst().orElse(null) : null;
        if (active == null && specifications) {
            active = db.queryForList("""
                select s.id as specification_id, s.title, s.version as revision, 'DRAFT' as stage
                from specifications s
                join spec_revisions v on v.project_id = s.project_id and v.spec_id = s.id and v.version = s.version
                where s.project_id = ? and s.template_version like 'feature-rfc@%'
                  and not exists (
                      select 1 from rfc_reviews r where r.project_id = s.project_id
                        and r.specification_id = s.id and r.revision = s.version
                  )
                order by v.created_at desc, s.id limit 1
                """, projectId).stream().findFirst().orElse(null);
        }
        return new Summary(active, builds, deliveries);
    }
}
