import hashlib
import json
import sys
import unittest
from types import SimpleNamespace
from unittest.mock import Mock, patch

from saas_trial_domain import NETWORKS, admin_proof, assign_domain
from saas_trial_queue import confirm


class TrialDomainTest(unittest.TestCase):
    def setUp(self):
        self.key = "KONEKTAG_CG"
        account = "11111111-1111-4111-8111-111111111111"
        identity = json.dumps([self.key, "trial:" + account], separators=(",", ":"))
        ref = "Konektag SaaS " + hashlib.sha256(identity.encode()).hexdigest()
        self.data = dict(site_key=self.key, account_id=account, domain="fixture.erp.konektag.eu",
                         plan_name="Monthly", customer="C1")
        self.doc = SimpleNamespace(name="C1", disabled=False, customer_type="Company", alias="fixture",
                                   industry="Restaurant", owner="integration", customer_primary_address="A",
                                   customer_details=ref, k360_client_site="", save=Mock(), reload=Mock())
        plan = SimpleNamespace(billing_interval="Month", billing_interval_count=1,
                               price_determination="Fixed Rate", cost=100, item="REST-SOCLE")
        self.frappe = Mock()
        self.frappe.get_doc.side_effect = lambda dt, *args, **kwargs: self.doc if dt == "Customer" else plan
        self.frappe.local.site = NETWORKS[self.key]
        self.frappe.local.sites_path = "/nonexistent"
        self.frappe.conf = {"k360_saas_integration_users": ["integration"]}
        self.frappe.db.exists.return_value = False
        it = SimpleNamespace(reserved_domain=Mock(return_value=self.data["domain"]))
        self.modules = patch.dict(sys.modules, {"konektag_360.ticketing.it": it})
        self.modules.start()
        self.addCleanup(self.modules.stop)

    def test_only_first_assignment_and_reread(self):
        for _ in range(2):
            assign_domain(self.frappe, self.key, self.data)
        self.assertEqual(self.doc.k360_client_site, self.data["domain"])
        self.doc.save.assert_called_once()
        self.doc.reload.assert_called_once()

    def test_owner_alias_account_and_industry(self):
        for key, value in [("owner", "someone"), ("alias", "other"), ("customer_details", "other"),
                           ("industry", ""), ("disabled", True), ("k360_client_site", "taken.erp.konektag.eu")]:
            with self.subTest(key=key), patch.object(self.doc, key, value), self.assertRaises(ValueError):
                assign_domain(self.frappe, self.key, self.data)
        self.doc.save.assert_not_called()

    def test_existing_subscription(self):
        self.frappe.db.exists.return_value = True
        with self.assertRaises(ValueError):
            assign_domain(self.frappe, self.key, self.data)
        self.doc.save.assert_not_called()

    def test_must_reread(self):
        self.doc.reload.side_effect = lambda: setattr(self.doc, "k360_client_site", "")
        with self.assertRaises(ValueError):
            assign_domain(self.frappe, self.key, self.data)

    @patch("saas_trial_queue.subprocess.run")
    def test_disallow_site_and_network_changes(self, command):
        for field, value in [("site_key", "EUROPE"), ("domain", "congo.erp.konektag.eu"),
                             ("domain", "example.org"), ("domain", "../other"), ("cmd", "anything")]:
            with self.subTest(field=field), self.assertRaises(ValueError):
                confirm(self.key, json.dumps({**self.data, field: value}))
        command.assert_not_called()

    @patch("saas_trial_queue.subprocess.run")
    def test_only_data_on_stdin(self, command):
        message = json.dumps(self.data)
        command.return_value.stdout = "DOMAIN_CONFIRMED\n"
        self.assertTrue(confirm(self.key, message))
        self.assertEqual(command.call_args.kwargs["input"], message)
        self.assertNotIn(self.data["domain"], str(command.call_args.args))

    def test_functional_admin_bound_to_site(self):
        domain = self.data["domain"]
        self.frappe.local.site = domain
        self.frappe.conf["konektag_functional_admin_users"] = ["Owner@example.test"]
        self.frappe.db.exists.return_value = True
        digest = hashlib.sha256((domain + ":owner@example.test").encode()).hexdigest()
        self.assertEqual(admin_proof(self.frappe, domain), digest)
        with self.assertRaises(ValueError):
            admin_proof(self.frappe, "other.erp.konektag.eu")
        self.frappe.db.exists.return_value = False
        with self.assertRaises(ValueError):
            admin_proof(self.frappe, domain)

    @patch("saas_trial_queue.subprocess.run")
    def test_ready_only_returns_digest(self, command):
        for result in ("DOMAIN_CONFIRMED", "admin@example.test", "abc", "a" * 64):
            command.return_value.stdout = result
            self.assertEqual(confirm(self.key, json.dumps(self.data), ready=True),
                             result if len(result) == 64 else False)
            self.assertEqual(command.call_args.args[0][-1], "READY")
