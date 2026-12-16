"""One fixed Bench operation, executed only by the operator-side launcher."""
import hashlib
import json
import os
import re
import sys

NETWORKS = {"KONEKTAG_CG": "congo.erp.konektag.eu", "EUROPE": "europe.erp.konektag.eu",
            "LIBAN": "liban.erp.konektag.eu"}


def validate_request(key, data):
    if not isinstance(data, dict) or set(data) != {"account_id", "site_key", "customer", "plan_name", "domain"}:
        raise ValueError("Invalid request")
    if key not in NETWORKS or data.get("site_key") != key:
        raise ValueError("Network mismatch")
    if not re.fullmatch(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", data["account_id"]):
        raise ValueError("Invalid account")
    if not re.fullmatch(r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.erp\.konektag\.eu", data["domain"]):
        raise ValueError("Invalid domain")
    if "--" in data["domain"] or data["domain"] in NETWORKS.values():
        raise ValueError("Reserved domain")
    for field in ("customer", "plan_name"):
        if not isinstance(data[field], str) or not 1 <= len(data[field]) <= 140:
            raise ValueError("Invalid reference")


def checked_customer(frappe, key, data):
    from konektag_360.ticketing.it import reserved_domain
    validate_request(key, data)
    if frappe.local.site != NETWORKS[key]:
        raise ValueError("Wrong Bench site")
    customer = frappe.get_doc("Customer", data["customer"], for_update=True)
    plan = frappe.get_doc("Subscription Plan", data["plan_name"])
    if (plan.billing_interval != "Month" or plan.billing_interval_count != 1
            or plan.price_determination != "Fixed Rate" or plan.cost <= 0 or not plan.item):
        raise ValueError("Invalid trial plan")
    identity = json.dumps([key, "trial:" + data["account_id"]], separators=(",", ":"))
    reference = "Konektag SaaS " + hashlib.sha256(identity.encode()).hexdigest()
    domain = data["domain"]
    if (customer.name != data["customer"] or customer.disabled or customer.customer_type != "Company" or not customer.customer_primary_address
            or not customer.industry or customer.customer_details != reference
            or customer.owner not in (frappe.conf.get("k360_saas_integration_users") or [])
            or customer.alias != domain.split(".")[0] or reserved_domain(customer) != domain):
        raise ValueError("Customer or domain mismatch")
    return customer


def assign_domain(frappe, key, data):
    customer = checked_customer(frappe, key, data)
    domain = data["domain"]
    if not customer.k360_client_site:
        if frappe.db.exists("Subscription", {"party_type": "Customer", "party": customer.name}):
            raise ValueError("Customer already subscribed")
        if os.path.lexists(os.path.join(frappe.local.sites_path, domain)):
            raise ValueError("Site already exists")
        customer.k360_client_site = domain
        customer.save()
        customer.reload()
    if customer.k360_client_site != domain:
        raise ValueError("Domain not confirmed")


def admin_proof(frappe, domain):
    admins = frappe.conf.get("konektag_functional_admin_users")
    if frappe.local.site != domain or not isinstance(admins, list) or len(admins) != 1:
        raise ValueError("Missing functional administrator")
    login = admins[0].strip().lower()
    if "@" not in login or not frappe.db.exists("User", {"name": login, "enabled": 1}):
        raise ValueError("Inactive functional administrator")
    return hashlib.sha256((domain + ":" + login).encode()).hexdigest()


def delivery_day(frappe, key, ticket, data):
    """First central resolution is immutable across retries and ticket reopenings."""
    from datetime import datetime
    from zoneinfo import ZoneInfo
    from frappe.utils import get_system_timezone
    from konektag_360.ticketing import it
    frappe.init(site=it.DESTINATION, sites_path=".")
    try:
        frappe.connect()
        rows = frappe.get_all("Issue", filters={"k360_it_source": NETWORKS[key],
                              "k360_local_request": ticket, "k360_category": it.CATEGORY},
                              fields=["name", "k360_it_context", "status"], limit_page_length=2)
        if len(rows) != 1:
            raise ValueError("Missing or ambiguous issue")
        issue = rows[0]
        ctx = json.loads(issue.k360_it_context)
        if ctx["customer"] != data["customer"] or ctx["domain"] != data["domain"]:
            raise ValueError("Issue mismatch")
        resolved = frappe.db.get_value("Merchant Ticket Event", {"issue": issue.name, "status": "Resolved"},
                                       "creation", order_by="sequence asc")
        if not resolved and issue.status in ("Resolved", "Closed"):
            raise ValueError("Missing delivery event")
        if resolved:
            resolved = datetime.fromisoformat(str(resolved)).replace(tzinfo=ZoneInfo(get_system_timezone()))
        return ctx, resolved
    finally:
        frappe.destroy()


def align_window(frappe, key, data, ticket, context, resolved):
    from datetime import timedelta
    from zoneinfo import ZoneInfo
    from frappe.utils import get_system_timezone, getdate, nowdate
    from konektag_360.ticketing import it
    customer = checked_customer(frappe, key, data)
    request = frappe.get_doc("Merchant Request", ticket, for_update=True)
    if (customer.k360_client_site != data["domain"] or request.category != it.CATEGORY
            or json.loads(request.k360_it_context) != context
            or (not resolved and request.status in ("Resolved", "Closed"))):
        raise ValueError("Trial request mismatch")
    sub = frappe.get_doc("Subscription", context["subscription"], for_update=True)
    if (sub.party_type != "Customer" or sub.party != customer.name or sub.docstatus == 2
            or sub.k360_access_mode != "Trial" or sub.status not in ("Trialing", "Completed")
            or len(sub.plans) != 1 or sub.plans[0].plan != data["plan_name"]
            or sub.cancelation_date or sub.k360_access_invoice
            or frappe.db.exists("Subscription", {"party_type": "Customer", "party": customer.name,
                                                 "name": ["!=", sub.name], "docstatus": ["!=", 2]})):
        raise ValueError("Ineligible trial")
    today = getdate(nowdate())
    # Provisioning needs active rights. Roll the provisional window forward
    # only until the first verified delivery, then freeze it on that local day.
    start = resolved.astimezone(ZoneInfo(get_system_timezone())).date() if resolved else today
    if start > today or start < getdate(sub.creation):
        raise ValueError("Invalid trial date")
    if getdate(sub.start_date) == start:
        return "ALIGNED"
    end = start + timedelta(days=9)
    sub.db_set(dict(start_date=start, trial_period_start=start, current_invoice_start=start,
                    end_date=end, trial_period_end=end, current_invoice_end=end,
                    status="Trialing" if end >= today else "Completed"))
    return "UPDATED"


def main():
    import frappe
    key = sys.argv[1]
    data = json.loads(sys.stdin.buffer.read(4097))
    window = sys.argv[2:] == ["WINDOW"]
    ticket = data.pop("ticket") if window else None
    validate_request(key, data)
    os.chdir("/home/frappe/frappe-bench/sites")
    if window:
        if not re.fullmatch(r"[a-zA-Z0-9_-]{1,140}", ticket):
            raise ValueError("Invalid ticket")
        context, resolved = delivery_day(frappe, key, ticket, data)
    frappe.init(site=NETWORKS[key], sites_path=".")
    try:
        frappe.connect()
        frappe.set_user("Administrator")
        if window:
            result = align_window(frappe, key, data, ticket, context, resolved)
            frappe.db.commit()
            print(result)
            return
        if sys.argv[2:] == ["READY"]:
            if checked_customer(frappe, key, data).k360_client_site != data["domain"]:
                raise ValueError("Domain not assigned")
            frappe.db.rollback()
        else:
            assign_domain(frappe, key, data)
            frappe.db.commit()
            print("DOMAIN_CONFIRMED")
            return
    finally:
        frappe.destroy()

    frappe.init(site=data["domain"], sites_path=".")
    try:
        frappe.connect()
        print(admin_proof(frappe, data["domain"]))
    finally:
        frappe.destroy()


if __name__ == "__main__":
    main()
