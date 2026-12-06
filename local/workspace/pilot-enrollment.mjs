import assert from "node:assert/strict";
import {
  sql,
  uuid,
  localProvider,
} from "../practitioner-schedules/fixture.mjs";

// Local platform provisioning, after ordinary manager setup and before measurement.
export function enrollPractice(practice) {
  assert.ok(
    [
      "http://127.0.0.1:56821",
      "http://127.0.0.1:57021",
      "http://127.0.0.1:59421",
      "http://127.0.0.1:57121",
      "http://127.0.0.2:56821",
      "http://127.0.0.2:57021",
      "http://127.0.0.2:57121",
    ].includes(localProvider.origin),
  );
  const tenant = uuid(practice.target);
  const seat = (account) =>
    uuid(
      sql(
        "select id from reserve.memberships where tenant_id='" +
          tenant +
          "' and user_id='" +
          uuid(account.id) +
          "' and status='ACTIVE'",
      ),
    );
  sql(`begin isolation level serializable;
    insert into reserve_internal.named_desk_envelopes(tenant_id,location_id,first_membership,second_membership)
    values('${tenant}','${uuid(practice.location)}','${seat(practice.first)}','${seat(practice.second)}');commit`);
}
