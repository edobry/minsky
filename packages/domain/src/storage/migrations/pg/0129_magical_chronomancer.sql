CREATE INDEX "idx_asks_unclaimed_operator" ON "asks" USING btree ("created_at","id") WHERE 
  routing_target = 'operator' AND state IN ('routed', 'suspended')
  AND kind <> 'coordination.notify'
  AND severity IS NULL AND principal_paged_at IS NULL
  AND response IS NULL AND responded_at IS NULL AND closed_at IS NULL
  AND NOT (metadata ? 'operatorNotificationClaimedAt')
;