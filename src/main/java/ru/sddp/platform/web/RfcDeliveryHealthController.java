package ru.sddp.platform.web;

import java.util.Map;
import java.util.UUID;
import org.springframework.boot.autoconfigure.condition.ConditionalOnProperty;
import org.springframework.jdbc.core.JdbcTemplate;
import org.springframework.web.bind.annotation.GetMapping;
import org.springframework.web.bind.annotation.PathVariable;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;
import ru.sddp.platform.service.ProjectService;

@RestController
@RequestMapping("/api/v1/projects/{projectId}/rfc-reviews/delivery-health")
@ConditionalOnProperty(name="sddp.specifications.enabled",havingValue="true")
public class RfcDeliveryHealthController {
    private final JdbcTemplate db;
    private final ProjectService projects;

    public RfcDeliveryHealthController(JdbcTemplate db,ProjectService projects) {
        this.db=db;
        this.projects=projects;
    }

    @GetMapping
    public Map<String,Object> health(@PathVariable UUID projectId) {
        projects.require(projectId);
        return db.queryForMap("""
            select count(*) filter (where a.status='PENDING') as pending,
                   count(*) filter (where a.status='RUNNING') as running,
                   count(*) filter (where a.status='RUNNING' and a.claimed_at < now()-interval '5 minutes') as expired_claims,
                   count(*) filter (where a.status='FAILED') as failed,
                   count(*) filter (where a.status='UNKNOWN') as awaiting_reconciliation,
                   count(*) filter (where a.attempts>1 and a.status in ('FAILED','UNKNOWN')) as unresolved_retries,
                   extract(epoch from now()-min(p.confirmed_at) filter (where a.status='PENDING'))::bigint
                       as oldest_pending_seconds,
                   max(a.completed_at) filter (where a.status='SUCCEEDED') as last_success_at,
                   extract(epoch from now()-max(a.completed_at) filter (where a.status='SUCCEEDED'))::bigint
                       as last_success_age_seconds
            from rfc_delivery_plans p join rfc_delivery_actions a on a.plan_id=p.id
            where p.project_id=?
            """,projectId);
    }
}
