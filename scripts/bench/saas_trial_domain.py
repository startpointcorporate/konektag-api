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


def main():
    import frappe
    key = sys.argv[1]
    data = json.loads(sys.stdin.buffer.read(4097))
    validate_request(key, data)
    os.chdir("/home/frappe/frappe-bench/sites")
    frappe.init(site=NETWORKS[key], sites_path=".")
    try:
        frappe.connect()
        frappe.set_user("Administrator")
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
