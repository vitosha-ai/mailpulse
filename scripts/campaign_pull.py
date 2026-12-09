"""Campaign list pull from Apollo (generalised from bc_pull.py).

Reuses the research agent's Apollo client (read-only import). Search is free;
each revealed email spends one credit. Resumable. People already present in any
earlier campaign CSV are skipped BEFORE reveal, so no credit is spent on them.

  py campaign_pull.py fo --dry-run
  py campaign_pull.py fo
"""
import argparse
import csv
import os
import sys
from datetime import datetime, timezone
from pathlib import Path

import requests

sys.path.insert(0, r"C:\vitosha-research-agent")
from apollo import Apollo, ApolloCreditsError  # noqa: E402

DL = Path(r"C:\Users\anumo\Downloads")

# Contact Vault (MailPulse -> Supabase). Apollo search results are redacted, so
# the "do we already own this person?" check runs on each revealed batch; rows
# the vault already holds are dropped, and every new row is written to the
# vault so the team page and the agents see it. Set VAULT_URL + VAULT_TOKEN
# (MailPulse's OUTBOUND_INGEST_TOKEN); without them the pull behaves as before.
VAULT_URL = os.environ.get("VAULT_URL", "").rstrip("/")
VAULT_TOKEN = os.environ.get("VAULT_TOKEN", "")


def vault_post(path, payload):
    if not (VAULT_URL and VAULT_TOKEN):
        return None
    try:
        r = requests.post(f"{VAULT_URL}{path}", json=payload,
                          headers={"Authorization": f"Bearer {VAULT_TOKEN}"}, timeout=120)
        r.raise_for_status()
        return r.json()
    except Exception as e:  # the vault must never break a pull
        print(f"  vault {path} failed: {str(e)[:120]}")
        return None
FIELDS = ["email", "first_name", "last_name", "title", "company", "domain", "segment", "apollo_id"]

FINANCE = ["CFO", "Chief Financial Officer", "Controller", "VP Finance", "Director of Finance"]
IT = ["CIO", "Chief Information Officer", "CTO", "VP IT", "VP Information Technology",
      "IT Director", "Director of IT", "Head of IT", "IT Manager"]
DATA = ["Chief Data Officer", "VP Data", "Head of Data", "Director of Data", "Director of Analytics",
        "VP Analytics", "Director of Business Intelligence", "Head of Analytics",
        "CIO", "Chief Information Officer", "CTO", "IT Director"]
MKT_DATA = ["CMO", "Chief Marketing Officer", "VP Marketing", "Head of Marketing",
            "Director of Marketing Operations", "Director of Marketing Technology", "Head of CRM",
            "Director of CRM", "VP Growth", "Director of Lifecycle Marketing", "Chief Data Officer",
            "VP Data", "Head of Data", "Director of Data", "Director of Analytics"]
CDP = ["segment", "segment_io", "tealium", "mparticle", "treasure_data",
       "adobe_experience_platform", "salesforce_cdp"]
ERP_BUYERS = FINANCE + ["CIO", "IT Director", "ERP Manager", "Director of Business Systems", "VP Operations"]
COMMON = {
    "person_locations": ["United States"],
    "organization_locations": ["United States"],
    "not_organization_naics_codes": ["5613", "5415", "5416", "92"],
    "contact_email_status": ["verified"],
    # Apollo-side dedupe (owner 2026-11-12): exclude everyone the team has ever
    # saved/revealed — Apollo already knows who we paid for, so the slow
    # per-batch vault round-trips are no longer needed mid-pull. The vault is
    # backfilled from the CSVs after each pull (scripts/vault_backfill.py).
    "prospected_by_current_team": ["no"],
}
M365_UIDS = ["office_365", "microsoft_office_365"]

CAMPAIGNS = {
    "fo": ("fo-campaign-apollo.csv", [
        ("F1-legacy-ax", {"person_titles": ERP_BUYERS, "organization_num_employees_ranges": ["200,1000"],
                          "currently_using_any_of_technology_uids": ["microsoft_dynamics_ax", "dynamics_ax"]}),
        ("F2-on-dynamics-365", {"person_titles": ERP_BUYERS, "organization_num_employees_ranges": ["200,1000"],
                                "currently_using_any_of_technology_uids": [
                                    "microsoft_dynamics_365", "dynamics_365",
                                    "microsoft_dynamics_365_finance_and_operations"]}),
        ("F3-competitor-erp", {"person_titles": ERP_BUYERS, "organization_num_employees_ranges": ["200,1000"],
                               "currently_using_any_of_technology_uids": [
                                   "epicor", "infor", "jd_edwards", "sage_x3", "syspro"]}),
    ]),
    "fabric": ("fabric-campaign-apollo.csv", [
        ("D3-older-azure-data", {"person_titles": DATA, "organization_num_employees_ranges": ["50,1000"],
                                 "currently_using_any_of_technology_uids": [
                                     "azure_synapse_analytics", "azure_synapse", "azure_data_factory",
                                     "microsoft_azure_data_factory", "azure_data_lake"]}),
        ("D1-power-bi-no-platform", {"person_titles": DATA, "organization_num_employees_ranges": ["50,1000"],
                                     "currently_using_any_of_technology_uids": ["microsoft_power_bi", "power_bi"],
                                     "currently_not_using_any_of_technology_uids": [
                                         "microsoft_fabric", "databricks", "snowflake"]}),
        ("D2-legacy-ms-reporting", {"person_titles": DATA, "organization_num_employees_ranges": ["50,1000"],
                                    "currently_using_any_of_technology_uids": [
                                        "sql_server_reporting_services", "microsoft_sql_server_reporting_services",
                                        "microsoft_sql_server", "sql_server"],
                                    "currently_not_using_any_of_technology_uids": [
                                        "microsoft_power_bi", "power_bi", "microsoft_fabric"]}),
        ("D4-competing-bi", {"person_titles": DATA, "organization_num_employees_ranges": ["50,1000"],
                             "currently_using_all_of_technology_uids": ["office_365"],
                             "currently_using_any_of_technology_uids": ["tableau", "qlik", "qlikview", "looker"],
                             "currently_not_using_any_of_technology_uids": [
                                 "microsoft_power_bi", "power_bi", "microsoft_fabric"]}),
    ]),
    "customerlake": ("customerlake-campaign-apollo.csv", [
        ("C1-databricks-plus-martech", {"person_titles": MKT_DATA, "organization_num_employees_ranges": ["50,5000"],
                                        "currently_using_all_of_technology_uids": ["databricks"],
                                        "currently_using_any_of_technology_uids": CDP + [
                                            "braze", "iterable", "klaviyo", "salesforce_marketing_cloud"]}),
        ("C2-databricks-only", {"person_titles": MKT_DATA, "organization_num_employees_ranges": ["50,5000"],
                                "currently_using_any_of_technology_uids": ["databricks"]}),
        ("C3-cdp-no-databricks", {"person_titles": MKT_DATA, "organization_num_employees_ranges": ["50,5000"],
                                  "currently_using_any_of_technology_uids": CDP,
                                  "currently_not_using_any_of_technology_uids": ["databricks"]}),
    ]),
    "m365": ("m365-campaign-apollo.csv", [
        ("M3-onprem-exchange", {"person_titles": IT, "organization_num_employees_ranges": ["50,1000"],
                                "currently_using_any_of_technology_uids": ["microsoft_exchange", "microsoft_exchange_server"],
                                "currently_not_using_any_of_technology_uids": M365_UIDS}),
        ("M1-google-workspace", {"person_titles": IT, "organization_num_employees_ranges": ["50,1000"],
                                 "currently_using_any_of_technology_uids": ["google_apps", "google_workspace", "gmail"],
                                 "currently_not_using_any_of_technology_uids": M365_UIDS}),
        # Copilot / agents audience: senior IT only, strict titles, 200+ employees, capped.
        ("M2-on-m365-copilot", {"person_titles": ["CIO", "Chief Information Officer", "CTO", "VP IT",
                                                  "VP Information Technology", "Head of IT"],
                                "include_similar_titles": False,
                                "organization_num_employees_ranges": ["200,1000"],
                                "currently_using_any_of_technology_uids": M365_UIDS}),
    ]),
}

D365_GCC = ["microsoft_dynamics_365", "dynamics_365", "microsoft_dynamics_365_finance_and_operations",
            "microsoft_dynamics_ax", "dynamics_ax", "microsoft_dynamics"]
UAE = {"person_locations": ["United Arab Emirates"], "currently_using_any_of_technology_uids": D365_GCC}
DATA_LEADERS = ["Chief Data Officer", "VP Data", "Head of Data", "Director of Data", "Director of Data Engineering",
                "Head of Data Engineering", "VP Analytics", "Director of Analytics", "Head of Data Science",
                "Director of Data Science", "Data Architect", "Director of Business Intelligence", "CTO", "CIO"]
NA = {"person_locations": ["United States", "Canada"], "organization_locations": ["United States", "Canada"],
      "organization_num_employees_ranges": ["200,5000"], "currently_not_using_any_of_technology_uids": ["databricks"],
      "person_titles": DATA_LEADERS}
# Smartlead draft 4129598 "Databricks Lakehouse: one platform..." (10.12.2026). Order = fit; file capped at 4,000.
CAMPAIGNS["databricks-lakehouse"] = ("databricks-lakehouse-campaign-apollo.csv", [
    ("L1-hiring-data-eng", {**NA, "q_organization_job_titles": ["data engineer", "machine learning engineer",
                                                                 "data platform engineer", "analytics engineer"],
                            "organization_job_posted_at_range": {"min": "2026-08-12", "max": "2026-10-12"}}),
    ("L2-warehouse-lake-sprawl", {**NA, "currently_using_any_of_technology_uids": [
        "amazon_redshift", "azure_synapse_analytics", "azure_synapse", "teradata", "ibm_netezza",
        "apache_hadoop", "cloudera", "apache_hive", "oracle_exadata", "google_bigquery"]}),
    ("L3-streaming-ml-no-lakehouse", {**NA, "currently_using_any_of_technology_uids": [
        "apache_kafka", "apache_spark", "apache_airflow", "tensorflow", "pytorch", "amazon_sagemaker", "mlflow", "dbt"]}),
])
# Smartlead draft 4129541 "Data & AI - Fabric" (10.12.2026). Same copy as September's Fabric
# campaign, whose 7,676 people are in the vault and skipped; these are the NEXT pools, by fit.
FAB_NO = ["microsoft_fabric", "databricks", "snowflake"]
CAMPAIGNS["fabric-2"] = ("fabric-2-campaign-apollo.csv", [
    ("F1-hiring-bi-data", {"person_titles": DATA, "organization_num_employees_ranges": ["50,5000"],
                           "currently_using_all_of_technology_uids": ["office_365"],
                           "q_organization_job_titles": ["power bi developer", "business intelligence developer",
                                                         "data engineer", "analytics engineer", "data analyst"],
                           "organization_job_posted_at_range": {"min": "2026-08-12", "max": "2026-10-12"},
                           "currently_not_using_any_of_technology_uids": FAB_NO}),
    ("F2-power-bi-1k-5k", {"person_titles": DATA, "organization_num_employees_ranges": ["1001,5000"],
                           "currently_using_any_of_technology_uids": ["microsoft_power_bi", "power_bi"],
                           "currently_not_using_any_of_technology_uids": FAB_NO}),
    ("F3-canada-ms-data", {"person_titles": DATA, "organization_num_employees_ranges": ["50,5000"],
                           "person_locations": ["Canada"], "organization_locations": ["Canada"],
                           "currently_using_any_of_technology_uids": ["microsoft_power_bi", "power_bi",
                               "sql_server_reporting_services", "microsoft_sql_server", "azure_synapse_analytics",
                               "azure_data_factory"],
                           "currently_not_using_any_of_technology_uids": FAB_NO}),
    ("F4-legacy-ms-1k-5k", {"person_titles": DATA, "organization_num_employees_ranges": ["1001,5000"],
                            "currently_using_any_of_technology_uids": ["sql_server_reporting_services",
                                "microsoft_sql_server_reporting_services", "microsoft_sql_server", "sql_server",
                                "azure_synapse_analytics", "azure_synapse", "azure_data_factory"],
                            "currently_not_using_any_of_technology_uids": ["microsoft_power_bi", "power_bi"] + FAB_NO}),
])
# Smartlead draft 4129417 "M365 - Power BI 10.12.2026": Power BI ADOPTION pitch for companies still
# reporting by hand from spreadsheets. Buyers = the people who suffer (finance/ops) + the IT head.
REPORT_BUYERS = ["CFO", "Chief Financial Officer", "Controller", "VP Finance", "Director of Finance", "FP&A Manager",
                 "Director of FP&A", "VP Operations", "Director of Operations", "COO", "CIO", "IT Director",
                 "IT Manager", "Director of Analytics"]
NO_BI = ["microsoft_power_bi", "power_bi", "tableau", "qlik", "qlikview", "looker", "domo", "sisense", "microsoft_fabric"]
ERP_ANY = ["microsoft_dynamics_365", "dynamics_365", "microsoft_dynamics_nav", "microsoft_dynamics_gp", "microsoft_dynamics",
           "netsuite", "sage_intacct", "sage_100", "sage_300", "quickbooks", "epicor", "infor", "syspro"]
CAMPAIGNS["m365-power-bi"] = ("m365-power-bi-campaign-apollo.csv", [
    ("P1-hiring-analysts", {"person_titles": REPORT_BUYERS, "organization_num_employees_ranges": ["50,1000"],
                            "currently_using_all_of_technology_uids": ["office_365"],
                            "q_organization_job_titles": ["financial analyst", "business analyst", "reporting analyst",
                                                          "data analyst", "fp&a analyst"],
                            "organization_job_posted_at_range": {"min": "2026-08-12", "max": "2026-10-12"},
                            "currently_not_using_any_of_technology_uids": NO_BI}),
    ("P2-erp-no-bi", {"person_titles": REPORT_BUYERS, "organization_num_employees_ranges": ["50,1000"],
                      "currently_using_all_of_technology_uids": ["office_365"],
                      "currently_using_any_of_technology_uids": ERP_ANY,
                      "currently_not_using_any_of_technology_uids": NO_BI}),
    ("P3-canada-no-bi", {"person_titles": REPORT_BUYERS, "organization_num_employees_ranges": ["50,1000"],
                         "person_locations": ["Canada"], "organization_locations": ["Canada"],
                         "currently_using_all_of_technology_uids": ["office_365"],
                         "currently_using_any_of_technology_uids": ERP_ANY,
                         "currently_not_using_any_of_technology_uids": NO_BI}),
])
# Smartlead draft 4129359 "D365 - Finance & Operations 10.12.2026": ADOPTION pitch (finance + ops on
# separate systems and spreadsheets). September's F&O people are in the vault and skipped.
FO_BUYERS = ["CFO", "Chief Financial Officer", "Controller", "VP Finance", "Director of Finance", "COO", "VP Operations",
             "Director of Operations", "VP Supply Chain", "Director of Supply Chain", "Head of Procurement",
             "Director of Procurement", "CIO", "IT Director", "ERP Manager", "Director of Business Systems"]
FO_NA = {"person_titles": FO_BUYERS, "person_locations": ["United States", "Canada"],
         "organization_locations": ["United States", "Canada"],
         "currently_not_using_any_of_technology_uids": ["microsoft_dynamics_365", "dynamics_365",
                                                        "microsoft_dynamics_365_finance_and_operations", "microsoft_dynamics_ax"]}
CAMPAIGNS["d365-fo-2"] = ("d365-fo-2-campaign-apollo.csv", [
    ("O1-hiring-erp-scm-roles", {**FO_NA, "organization_num_employees_ranges": ["200,5000"],
                                 "q_organization_job_titles": ["erp analyst", "erp business analyst", "supply chain analyst",
                                                               "inventory analyst", "procurement specialist",
                                                               "accounts payable specialist", "financial systems analyst"],
                                 "organization_job_posted_at_range": {"min": "2026-08-12", "max": "2026-10-12"}}),
    ("O2-outgrown-accounting", {**FO_NA, "organization_num_employees_ranges": ["200,5000"],
                                "currently_using_any_of_technology_uids": ["quickbooks", "sage_50", "sage_100", "sage_300",
                                    "sage_intacct", "microsoft_dynamics_gp", "microsoft_dynamics_nav", "xero"]}),
    ("O3-competitor-erp-1k-5k", {**FO_NA, "organization_num_employees_ranges": ["1001,5000"],
                                 "currently_using_any_of_technology_uids": ["epicor", "infor", "jd_edwards", "sage_x3",
                                                                            "syspro", "netsuite"]}),
])
# Smartlead draft 4129091 "Dynamics 365 Business Central 10.12.2026": "entry-level or outdated accounting
# software" pitch. September's BC pools (50-1,000 US finance titles) are in the vault; these are the next pools.
BC_ENTRY = ["quickbooks", "sage_50", "sage_100", "sage_300", "xero", "microsoft_dynamics_gp", "microsoft_dynamics_nav"]
BC_NO = ["microsoft_dynamics_365", "dynamics_365", "microsoft_dynamics_365_business_central", "netsuite", "sage_intacct"]
BC_FIN = ["CFO", "Chief Financial Officer", "Controller", "VP Finance", "Director of Finance", "Finance Manager",
          "Accounting Manager"]
BC_OWNER = ["COO", "VP Operations", "Director of Operations", "President", "CEO", "Owner"]
CAMPAIGNS["bc-2"] = ("bc-2-campaign-apollo.csv", [
    ("B1-hiring-accounting-staff", {"person_titles": BC_FIN + BC_OWNER, "organization_num_employees_ranges": ["20,500"],
                                    "currently_using_any_of_technology_uids": BC_ENTRY,
                                    "q_organization_job_titles": ["staff accountant", "accountant", "bookkeeper",
                                                                  "accounts payable", "accounts receivable", "accounting manager"],
                                    "organization_job_posted_at_range": {"min": "2026-08-12", "max": "2026-10-12"},
                                    "currently_not_using_any_of_technology_uids": BC_NO}),
    ("B2-canada-entry-accounting", {"person_titles": BC_FIN + BC_OWNER, "organization_num_employees_ranges": ["20,1000"],
                                    "person_locations": ["Canada"], "organization_locations": ["Canada"],
                                    "currently_using_any_of_technology_uids": BC_ENTRY,
                                    "currently_not_using_any_of_technology_uids": BC_NO}),
    ("B3-owner-ops-50-500", {"person_titles": BC_OWNER + ["Finance Manager", "Accounting Manager"],
                             "organization_num_employees_ranges": ["50,500"],
                             "currently_using_any_of_technology_uids": BC_ENTRY,
                             "currently_not_using_any_of_technology_uids": BC_NO}),
    ("B4-finance-20-49", {"person_titles": BC_FIN + ["President", "CEO", "Owner"], "organization_num_employees_ranges": ["20,49"],
                          "currently_using_any_of_technology_uids": BC_ENTRY,
                          "currently_not_using_any_of_technology_uids": BC_NO}),
])
# ---- Proof-led lanes (2026-11-07): each cites a vitoshainc.com case study and a dated public trigger.
# Hiring window = last 90 days. Capped at 2 contacts per company BEFORE reveal.
HIRED = {"min": "2026-08-09", "max": "2026-11-07"}
US = {"person_locations": ["United States"], "organization_locations": ["United States"], "_per_company": 2}
AML_TITLES = ["Chief Compliance Officer", "BSA Officer", "BSA/AML Officer", "Head of Financial Crimes", "Director of Financial Crimes",
              "Chief Risk Officer", "Head of Compliance", "Director of Compliance", "Chief Information Officer", "CIO",
              "Chief Operating Officer", "COO"]
CAMPAIGNS["lane1-aml"] = ("lane1-aml-campaign-apollo.csv", [
    # banks named in public OCC/FinCEN AML orders in the last 12 months (3 contacts each)
    ("A0-named-aml-orders", {**US, "_per_company": 3, "person_titles": AML_TITLES,
                             "q_organization_domains_list": ["bankofamerica.com", "americanexpress.com", "cfsb.com", "unitedtexasbank.com"]}),
    ("A1-banks-hiring-aml", {**US, "person_titles": AML_TITLES, "organization_num_employees_ranges": ["200,10000"],
                             "organization_naics_codes": ["5221"],
                             "q_organization_job_titles": ["bsa analyst", "aml analyst", "aml investigator", "bsa/aml", "financial crimes",
                                                           "transaction monitoring", "sanctions analyst", "fraud and aml"],
                             "organization_job_posted_at_range": HIRED}),
])
CAMPAIGNS["lane2-claims"] = ("lane2-claims-campaign-apollo.csv", [
    ("C1-insurers-hiring-claims-ai", {**US, "person_titles": ["Chief Claims Officer", "VP Claims", "Head of Claims", "SVP Claims",
                                      "Director of Claims", "Chief Information Officer", "CIO", "Chief Data Officer", "VP Data",
                                      "Head of Data Science", "Chief Digital Officer", "VP Innovation"],
                                      "organization_naics_codes": ["5241"],
                                      "q_organization_job_titles": ["claims data scientist", "data scientist", "machine learning engineer",
                                                                    "claims automation", "claims analyst", "claims systems analyst", "ai engineer"],
                                      "organization_job_posted_at_range": HIRED}),
])
CAMPAIGNS["lane3-warehouse"] = ("lane3-warehouse-campaign-apollo.csv", [
    ("W1-distributors-hiring-warehouse", {**US, "person_titles": ["VP Operations", "VP Supply Chain", "Director of Operations",
                                          "Director of Supply Chain", "COO", "VP Logistics", "Director of Logistics",
                                          "Director of Distribution", "CIO", "IT Director", "ERP Manager"],
                                          "organization_num_employees_ranges": ["100,5000"], "organization_naics_codes": ["42", "493", "484"],
                                          "q_organization_job_titles": ["warehouse manager", "warehouse supervisor", "inventory manager",
                                                                        "inventory control", "distribution center manager", "supply chain analyst", "wms"],
                                          "organization_job_posted_at_range": HIRED,
                                          "not_organization_naics_codes": ["5613", "5415", "5416", "92"]}),
])
CAMPAIGNS["lane4-clinical"] = ("lane4-clinical-campaign-apollo.csv", [
    ("H1-health-systems-hiring-data", {**US, "person_titles": ["Chief Information Officer", "CIO", "Chief Data Officer", "Chief Analytics Officer",
                                       "VP Analytics", "Director of Analytics", "Director of Business Intelligence", "VP Quality",
                                       "Chief Quality Officer", "Chief Medical Information Officer", "VP Data", "Director of Data"],
                                       "organization_num_employees_ranges": ["500,100000"], "organization_naics_codes": ["622", "621"],
                                       "currently_using_all_of_technology_uids": ["office_365"],
                                       "q_organization_job_titles": ["data engineer", "analytics engineer", "business intelligence developer",
                                                                     "data analyst", "clinical data analyst", "healthcare data analyst", "power bi developer"],
                                       "organization_job_posted_at_range": HIRED}),
])
CAMPAIGNS["lane5-kyc"] = ("lane5-kyc-campaign-apollo.csv", [
    ("K1-banks-hiring-kyc-onboarding", {**US, "person_titles": ["COO", "Chief Operating Officer", "Head of Onboarding", "Head of Operations",
                                        "VP Operations", "Chief Risk Officer", "Chief Lending Officer", "VP Lending",
                                        "Chief Information Officer", "CIO", "Chief Digital Officer"],
                                        "organization_num_employees_ranges": ["200,10000"], "organization_naics_codes": ["5221"],
                                        "q_organization_job_titles": ["kyc analyst", "kyc", "onboarding specialist", "client onboarding",
                                                                      "loan operations", "loan processor"],
                                        "organization_job_posted_at_range": HIRED}),
])
# ---- Batch-11 proof-led lanes (2026-11-12, owner-approved pull): same method as lanes 1-5.
# Case studies confirmed on vitoshainc.com 2026-11-12 (metrics quoted in the Email angles sheet).
# Hiring window = last 90 days. 2 contacts/company BEFORE reveal. COMMON already excludes
# staffing/IT-services/consulting/public-sector NAICS and enforces verified-only.
HIRED11 = {"min": "2026-08-14", "max": "2026-11-12"}
CAMPAIGNS["lane6-fraud"] = ("lane6-fraud-campaign-apollo.csv", [
    # Case study: Real-Time Fraud Detection Platform (top-10 bank) - 4x detection lift, 30% fewer false positives
    ("FR1-fis-hiring-fraud", {**US, "person_titles": ["Head of Fraud", "Director of Fraud", "VP Fraud", "Fraud Prevention Manager",
                              "Chief Risk Officer", "Head of Financial Crimes", "Director of Financial Crimes",
                              "Chief Operating Officer", "COO", "Chief Information Officer", "CIO"],
                              "organization_num_employees_ranges": ["200,10000"], "organization_naics_codes": ["5221", "5241"],
                              "q_organization_job_titles": ["fraud analyst", "fraud data scientist", "fraud investigator",
                                                            "fraud strategy", "fraud operations", "fraud detection"],
                              "organization_job_posted_at_range": HIRED11}),
])
CAMPAIGNS["lane7-close"] = ("lane7-close-campaign-apollo.csv", [
    # Case study: Finance Function Transformation - close from 15 days to 3 days, 50% manual effort eliminated
    ("FC1-hiring-close-staff", {**US, "_cap": 600, "person_titles": ["Controller", "CFO", "Chief Financial Officer",
                                "Chief Accounting Officer", "VP Finance", "Director of Finance", "Director of Accounting"],
                                "organization_num_employees_ranges": ["101,200", "201,500", "501,1000", "1001,2000"],
                                "q_organization_job_titles": ["senior accountant", "general ledger accountant", "accounting manager",
                                                              "assistant controller", "staff accountant", "month-end close"],
                                "organization_job_posted_at_range": HIRED11}),
])
CAMPAIGNS["lane8-treasury"] = ("lane8-treasury-campaign-apollo.csv", [
    # Case study: Real-Time Treasury & Liquidity (corporate bank) - 90% faster liquidity reporting, 40bps yield
    ("TR1-banks-hiring-treasury", {**US, "person_titles": ["Treasurer", "VP Treasury", "Head of Treasury", "Director of Treasury",
                                   "Treasury Manager", "CFO", "Chief Financial Officer", "Chief Investment Officer"],
                                   "organization_num_employees_ranges": ["200,10000"], "organization_naics_codes": ["5221", "523"],
                                   "q_organization_job_titles": ["treasury analyst", "treasury manager", "treasury operations",
                                                                 "liquidity analyst", "cash management"],
                                   "organization_job_posted_at_range": HIRED11}),
])
CAMPAIGNS["lane9-revrec"] = ("lane9-revrec-campaign-apollo.csv", [
    # Case study: Real Estate Revenue Recognition Platform - revenue close 10 days to 1, 100% ASC 606 compliance
    ("RR1-hiring-revenue-staff", {**US, "person_titles": ["CFO", "Chief Financial Officer", "Controller", "Chief Accounting Officer",
                                  "VP Finance", "Director of Finance", "Director of Revenue", "VP Revenue"],
                                  "organization_num_employees_ranges": ["101,200", "201,500", "501,1000", "1001,2000"],
                                  "organization_naics_codes": ["54", "531"],
                                  "q_organization_job_titles": ["revenue accountant", "revenue recognition", "revenue analyst",
                                                                "senior revenue accountant", "revenue manager", "billing manager"],
                                  "organization_job_posted_at_range": HIRED11}),
])
CAMPAIGNS["lane10-projcontrols"] = ("lane10-projcontrols-campaign-apollo.csv", [
    # Case study: Construction Project Controls & Compliance - 95% on-time reporting, 20% margin improvement
    ("PC1-hiring-project-controls", {**US, "person_titles": ["CFO", "Chief Financial Officer", "Director of Project Controls",
                                     "VP Project Controls", "VP Construction", "Director of Construction", "COO",
                                     "Director of Finance", "Controller", "VP Operations"],
                                     "organization_num_employees_ranges": ["101,200", "201,500", "501,1000", "1001,2000"],
                                     "organization_naics_codes": ["236", "237", "238", "531"],
                                     "q_organization_job_titles": ["project controls", "cost engineer", "project accountant",
                                                                   "cost analyst", "project scheduler"],
                                     "organization_job_posted_at_range": HIRED11}),
])
CAMPAIGNS["lane11-grants"] = ("lane11-grants-campaign-apollo.csv", [
    # Case study: Nonprofit Grant & Fund Accounting - 50% faster grant reporting, 100% audit trail
    ("GA1-nonprofits-hiring-grants", {**US, "person_titles": ["CFO", "Chief Financial Officer", "Controller", "VP Finance",
                                      "Director of Finance", "Executive Director", "Chief Operating Officer", "COO"],
                                      "organization_num_employees_ranges": ["101,200", "201,500", "501,1000", "1001,2000"],
                                      "organization_naics_codes": ["813", "611", "62"],
                                      "q_organization_job_titles": ["grant accountant", "grants manager", "grant accounting",
                                                                    "fund accountant", "grants administrator"],
                                      "organization_job_posted_at_range": HIRED11}),
])
# UAE e-invoicing: trigger is the mandate calendar (live 1 Jan 2027), not hiring. Case study:
# UAE E-Invoicing Compliance (manufacturer, D365 Finance) - 100% e-invoicing compliance.
# September's uae-fo-* contacts are in the vault and skipped automatically.
CAMPAIGNS["lane12-uae-einvoicing"] = ("lane12-uae-einvoicing-campaign-apollo.csv", [
    ("UE1-finance", {**UAE, "_per_company": 2, "person_titles": ["CFO", "Chief Financial Officer", "Finance Director",
                     "Head of Finance", "Financial Controller", "VP Finance", "Group CFO", "Head of Tax", "Tax Director",
                     "VAT Manager", "Group Tax Manager"]}),
    ("UE2-it-erp", {**UAE, "_per_company": 2, "person_titles": ["CIO", "Chief Information Officer", "IT Director", "Head of IT",
                    "ERP Manager", "Head of ERP", "Dynamics 365 Manager", "Director of Business Systems",
                    "Head of Digital Transformation"]}),
])

# ---- Batch-12 "wave 3" proof-led lanes (2026-11-14, Q1-budget-season push).
# Case studies confirmed on vitoshainc.com 2026-11-12. Hiring window = last 90 days.
HIRED12 = {"min": "2026-08-16", "max": "2026-11-14"}
CAMPAIGNS["lane13-loanorig"] = ("lane13-loanorig-campaign-apollo.csv", [
    # Case study: Automated SME Loan Origination (community bank) - 60% faster origination, -40% cost/loan
    ("LO1-banks-hiring-loan-ops", {**US, "_cap": 600, "person_titles": ["Chief Lending Officer", "VP Lending", "Head of Lending",
                                   "Chief Credit Officer", "COO", "Chief Operating Officer", "Head of Commercial Banking",
                                   "CIO", "Chief Information Officer", "Chief Digital Officer"],
                                   "organization_num_employees_ranges": ["200,10000"], "organization_naics_codes": ["5221"],
                                   "q_organization_job_titles": ["loan processor", "loan officer", "underwriter",
                                                                 "loan operations", "credit analyst", "commercial loan"],
                                   "organization_job_posted_at_range": HIRED12}),
])
CAMPAIGNS["lane14-tradefinance"] = ("lane14-tradefinance-campaign-apollo.csv", [
    # Case study: Trade Finance Document Automation - 70% faster document processing
    ("TF1-banks-hiring-trade-ops", {**US, "person_titles": ["Head of Trade Finance", "Director of Trade Finance",
                                    "VP Trade Finance", "Head of Transaction Banking", "COO", "Head of Operations",
                                    "CIO", "Chief Information Officer"],
                                    "organization_num_employees_ranges": ["200,10000"], "organization_naics_codes": ["5221"],
                                    "q_organization_job_titles": ["trade finance", "letters of credit", "documentary collections",
                                                                  "trade operations", "trade services"],
                                    "organization_job_posted_at_range": HIRED12}),
])
CAMPAIGNS["lane15-modelrisk"] = ("lane15-modelrisk-campaign-apollo.csv", [
    # Case study: AI Model Risk Governance (large bank) - 100% model inventory, 500+ models
    ("MR1-banks-hiring-model-risk", {**US, "person_titles": ["Chief Risk Officer", "Head of Model Risk", "Director of Model Risk",
                                     "Chief Model Risk Officer", "Head of Model Validation", "Chief Data Officer",
                                     "Chief Analytics Officer", "CIO"],
                                     "organization_num_employees_ranges": ["500,100000"], "organization_naics_codes": ["5221", "523"],
                                     "q_organization_job_titles": ["model risk", "model validation", "model governance",
                                                                   "ai governance", "ai risk"],
                                     "organization_job_posted_at_range": HIRED12}),
])
CAMPAIGNS["lane16-iso20022"] = ("lane16-iso20022-campaign-apollo.csv", [
    # Case study: ISO 20022 Payments Modernization (regional bank) - 100% compliance
    ("IS1-banks-hiring-payments", {**US, "person_titles": ["Head of Payments", "Director of Payments", "VP Payments",
                                   "Head of Payment Operations", "COO", "CIO", "Chief Information Officer",
                                   "Head of Treasury Services"],
                                   "organization_num_employees_ranges": ["200,10000"], "organization_naics_codes": ["5221"],
                                   "q_organization_job_titles": ["payments analyst", "payment operations", "iso 20022",
                                                                 "wire transfer", "payments product"],
                                   "organization_job_posted_at_range": HIRED12}),
])
CAMPAIGNS["lane17-complaints"] = ("lane17-complaints-campaign-apollo.csv", [
    # Case study: Complaints Intelligence & Conduct Risk - 40% faster resolution
    ("CO1-fis-hiring-complaints", {**US, "person_titles": ["Chief Compliance Officer", "Head of Compliance",
                                   "Chief Customer Officer", "Head of Customer Experience", "COO",
                                   "Head of Conduct Risk", "Chief Risk Officer"],
                                   "organization_num_employees_ranges": ["200,10000"], "organization_naics_codes": ["5221", "5241"],
                                   "q_organization_job_titles": ["complaints analyst", "complaints specialist", "conduct risk",
                                                                 "customer relations specialist", "regulatory complaints"],
                                   "organization_job_posted_at_range": HIRED12}),
])
CAMPAIGNS["lane18-wealth"] = ("lane18-wealth-campaign-apollo.csv", [
    # Case study: Wealth Advisor Intelligence Platform - 40% faster client reviews
    ("WA1-wealth-hiring-advisors", {**US, "person_titles": ["Chief Operating Officer", "COO", "Head of Wealth Management",
                                    "Director of Advisory Services", "Chief Digital Officer", "CIO",
                                    "Head of Practice Management", "President"],
                                    "organization_num_employees_ranges": ["100,10000"], "organization_naics_codes": ["523"],
                                    "q_organization_job_titles": ["financial advisor", "wealth advisor", "client associate",
                                                                  "portfolio analyst", "advisor support"],
                                    "organization_job_posted_at_range": HIRED12}),
])
CAMPAIGNS["lane19-mrp"] = ("lane19-mrp-campaign-apollo.csv", [
    # Case study: Trading & Distribution MRP - 30% inventory reduction
    ("MP1-distributors-hiring-planners", {**US, "person_titles": ["VP Supply Chain", "Director of Supply Chain", "VP Operations",
                                          "Director of Operations", "COO", "Director of Procurement", "Head of Planning",
                                          "CIO", "IT Director", "ERP Manager"],
                                          "organization_num_employees_ranges": ["100,5000"], "organization_naics_codes": ["42", "31", "32", "33"],
                                          "q_organization_job_titles": ["demand planner", "supply planner", "materials planner",
                                                                        "production planner", "buyer planner", "mrp"],
                                          "organization_job_posted_at_range": HIRED12}),
])

# ---- Batch-13 "wave 4" (2026-11-15, owner: "hit the market"): lanes from the
# MSFT story miner (Microsoft-attributed proof) + partner-intel lane ideas.
# Proof cited in copy = Microsoft customer stories ONLY (attributed), per doctrine.
HIRED13 = {"min": "2026-08-17", "max": "2026-11-15"}
CAMPAIGNS["lane20-bankcx"] = ("lane20-bankcx-campaign-apollo.csv", [
    # MSFT: Ally Financial (post-call effort -50%), Banco Bradesco (83% digital resolution)
    ("BX1-fis-hiring-service-staff", {**US, "_cap": 600, "person_titles": ["Chief Operating Officer", "COO",
        "Head of Customer Service", "VP Customer Service", "VP Customer Experience", "Director of Contact Center",
        "Head of Contact Center", "Chief Digital Officer", "CIO"],
        "organization_num_employees_ranges": ["200,10000"], "organization_naics_codes": ["5221", "5241"],
        "q_organization_job_titles": ["customer service representative", "contact center", "call center agent",
                                      "member service representative", "customer care"],
        "organization_job_posted_at_range": HIRED13}),
])
CAMPAIGNS["lane21-insurdoc"] = ("lane21-insurdoc-campaign-apollo.csv", [
    # MSFT: Aon (certificate handling 2-3x capacity), DOMCURA (10-min claim payouts, -50% op cost)
    ("ID1-insurers-hiring-processing", {**US, "person_titles": ["Chief Operating Officer", "COO", "VP Operations",
        "Head of Underwriting Operations", "Chief Claims Officer", "VP Claims", "Chief Information Officer", "CIO"],
        "organization_num_employees_ranges": ["100,10000"], "organization_naics_codes": ["5241", "5242"],
        "q_organization_job_titles": ["claims processor", "underwriting assistant", "policy administration",
                                      "insurance processor", "certificate of insurance", "policy services"],
        "organization_job_posted_at_range": HIRED13}),
])
CAMPAIGNS["lane22-clinicalai"] = ("lane22-clinicalai-campaign-apollo.csv", [
    # MSFT: Ottawa Hospital DAX Copilot (-70% clinician burnout, +2 ED patients/shift), Providence (35% faster)
    ("CA1-health-hiring-informatics", {**US, "person_titles": ["Chief Medical Information Officer", "CMIO",
        "Chief Information Officer", "CIO", "Chief Medical Officer", "VP Clinical Informatics",
        "Chief Nursing Officer", "Chief Nursing Informatics Officer"],
        "organization_num_employees_ranges": ["500,100000"], "organization_naics_codes": ["622", "621"],
        "q_organization_job_titles": ["clinical informatics", "medical scribe", "clinical documentation",
                                      "ehr analyst", "epic analyst", "informatics nurse"],
        "organization_job_posted_at_range": HIRED13}),
])
CAMPAIGNS["lane23-forecasting"] = ("lane23-forecasting-campaign-apollo.csv", [
    # MSFT: Canlak Coatings (forecast cycle 4 weeks -> 1), Poloplast (planning in ~1 minute)
    ("FC1-mfg-hiring-fpa", {**US, "person_titles": ["CFO", "Chief Financial Officer", "VP Finance",
        "Director of FP&A", "Director of Finance", "VP Financial Planning"],
        "organization_num_employees_ranges": ["100,5000"], "organization_naics_codes": ["31", "32", "33", "42"],
        "q_organization_job_titles": ["fp&a analyst", "financial analyst", "senior financial analyst",
                                      "financial planning analyst", "forecasting analyst"],
        "organization_job_posted_at_range": HIRED13}),
])
CAMPAIGNS["lane24-fieldservice"] = ("lane24-fieldservice-campaign-apollo.csv", [
    # MSFT: Siemens Smart Infrastructure (truck rolls -50%), Ziegler (+30% technician productivity)
    ("FS1-dealers-hiring-techs", {**US, "_cap": 600, "person_titles": ["VP Service", "Director of Service", "VP Operations",
        "Director of Field Service", "COO", "Chief Operating Officer", "General Manager", "CIO", "IT Director"],
        "organization_num_employees_ranges": ["100,5000"], "organization_naics_codes": ["423", "811", "238"],
        "q_organization_job_titles": ["field service technician", "service technician", "field technician",
                                      "service dispatcher", "field engineer"],
        "organization_job_posted_at_range": HIRED13}),
])
CAMPAIGNS["lane25-apautomation"] = ("lane25-apautomation-campaign-apollo.csv", [
    # MSFT: Komatsu Australia (99% invoice-model accuracy); partner-intel: AP compression = the money metric
    ("AP1-mfgdist-hiring-ap", {**US, "_cap": 600, "person_titles": ["CFO", "Chief Financial Officer", "Controller",
        "VP Finance", "Director of Finance", "Director of Shared Services", "Director of Accounting"],
        "organization_num_employees_ranges": ["100,5000"], "organization_naics_codes": ["31", "32", "33", "42"],
        "q_organization_job_titles": ["accounts payable", "ap specialist", "ap clerk", "invoice processing",
                                      "accounts payable specialist"],
        "organization_job_posted_at_range": HIRED13}),
])
CAMPAIGNS["lane26-creditunions"] = ("lane26-creditunions-campaign-apollo.csv", [
    # MSFT: TruStone Financial CU (~90% of 5,100 cases resolved via automation)
    ("CU1-cus-hiring-member-staff", {**US, "_cap": 600, "person_titles": ["President", "CEO", "Chief Operating Officer", "COO",
        "VP Member Experience", "VP Operations", "Chief Information Officer", "CIO", "VP Member Services"],
        "organization_num_employees_ranges": ["100,5000"],
        "q_organization_keyword_tags": ["credit union"],
        "q_organization_job_titles": ["member service representative", "teller", "branch manager",
                                      "member experience", "member services"],
        "organization_job_posted_at_range": HIRED13}),
])
CAMPAIGNS["lane27-copilotadoption"] = ("lane27-copilotadoption-campaign-apollo.csv", [
    # MSFT: First National Bank (80% adoption in weeks), Nasdaq boardroom (-60% reading time);
    # partner-intel: the #1 Modern Work motion, downsized to mid-market FS
    ("CP1-fs-hiring-workplace-it", {**US, "person_titles": ["CIO", "Chief Information Officer", "IT Director",
        "VP IT", "VP Information Technology", "CTO", "Head of IT", "Director of IT"],
        "organization_num_employees_ranges": ["100,5000"], "organization_naics_codes": ["5221", "5241", "523"],
        "q_organization_job_titles": ["m365 administrator", "microsoft 365", "sharepoint", "modern workplace",
                                      "collaboration engineer", "workplace technology", "intranet"],
        "organization_job_posted_at_range": HIRED13}),
])
CAMPAIGNS["lane28-insurdata"] = ("lane28-insurdata-campaign-apollo.csv", [
    # MSFT: Zavarovalnica Triglav (Fabric, 25-30% cost cut, 15X Spark), Bajaj Finserv (40% faster data prep)
    ("IN1-insurers-hiring-data", {**US, "person_titles": ["Chief Data Officer", "CIO", "Chief Information Officer",
        "VP Data", "Head of Data", "Director of Analytics", "VP Analytics", "Chief Actuary", "Chief Analytics Officer"],
        "organization_num_employees_ranges": ["200,10000"], "organization_naics_codes": ["5241"],
        "q_organization_job_titles": ["data engineer", "data analyst", "bi developer", "actuarial analyst",
                                      "business intelligence", "data scientist"],
        "organization_job_posted_at_range": HIRED13}),
])

# ---- Batch-14 "round 5" (2026-11-23): precision round. SMB/MID-MARKET band,
# keeps-only loading, caps ~300/lane, new verticals incl. public sector +
# education (owner 2026-11-23). Feedback applied: shorter copy, rotated
# verticals, no catch-alls.
HIRED14 = {"min": "2026-08-25", "max": "2026-11-23"}
CAMPAIGNS["lane29-bc-distributors"] = ("lane29-bc-distributors-campaign-apollo.csv", [
    # MSFT: Michelin agency hit 64% of sales plan in 4 months on Business Central
    ("BD1-small-dist-hiring-ops", {**US, "_cap": 300, "person_titles": ["Owner", "President", "CEO", "CFO",
        "Controller", "VP Operations", "General Manager", "Finance Manager"],
        "organization_num_employees_ranges": ["20,200"], "organization_naics_codes": ["42"],
        "q_organization_job_titles": ["staff accountant", "bookkeeper", "operations coordinator",
                                      "inventory clerk", "office manager", "accounting"],
        "organization_job_posted_at_range": HIRED14}),
])
CAMPAIGNS["lane30-paperless-mfg"] = ("lane30-paperless-mfg-campaign-apollo.csv", [
    # MSFT: Bartek - raw-material stock-outs down 85% going paper to digital on D365
    ("PM1-smb-mfg-hiring-production", {**US, "_cap": 300, "person_titles": ["President", "CEO", "COO",
        "VP Operations", "Director of Operations", "Plant Manager", "VP Manufacturing", "CFO"],
        "organization_num_employees_ranges": ["50,500"], "organization_naics_codes": ["31", "32", "33"],
        "q_organization_job_titles": ["production scheduler", "inventory control", "production planner",
                                      "materials coordinator", "shop floor", "production supervisor"],
        "organization_job_posted_at_range": HIRED14}),
])
CAMPAIGNS["lane31-epod"] = ("lane31-epod-campaign-apollo.csv", [
    # MSFT: BSi - delivery errors down 80% with digital proof-of-delivery on D365 Finance
    ("EP1-logistics-hiring-billing", {**US, "_cap": 300, "person_titles": ["CFO", "Controller", "VP Operations",
        "Director of Operations", "COO", "President", "Director of Logistics", "Billing Manager"],
        "organization_num_employees_ranges": ["50,1000"], "organization_naics_codes": ["484", "492", "42"],
        "q_organization_job_titles": ["billing clerk", "billing specialist", "dispatcher",
                                      "logistics coordinator", "accounts receivable"],
        "organization_job_posted_at_range": HIRED14}),
])
CAMPAIGNS["lane32-construction-d365"] = ("lane32-construction-d365-campaign-apollo.csv", [
    # MSFT: Ezra VeBitzaron - 75% less time on manual processes with Dynamics 365
    ("CM1-construction-hiring-admin", {**US, "_cap": 300, "person_titles": ["President", "CEO", "CFO", "COO",
        "VP Construction", "VP Operations", "Director of Construction", "Controller"],
        "organization_num_employees_ranges": ["50,1000"], "organization_naics_codes": ["236", "237", "238"],
        "q_organization_job_titles": ["project administrator", "project coordinator", "construction admin",
                                      "contract administrator", "office administrator"],
        "organization_job_posted_at_range": HIRED14}),
])
CAMPAIGNS["lane33-dealer-analytics"] = ("lane33-dealer-analytics-campaign-apollo.csv", [
    # MSFT: Southern States Material Handling - 90% data accuracy, 85% better operational visibility
    ("DA1-dealers-hiring-analysts", {**US, "_cap": 300, "person_titles": ["President", "CEO", "CFO", "COO",
        "VP Operations", "General Manager", "IT Director", "Director of Operations"],
        "organization_num_employees_ranges": ["50,1000"], "organization_naics_codes": ["423", "441", "811"],
        "q_organization_job_titles": ["business analyst", "data analyst", "operations analyst",
                                      "reporting analyst", "pricing analyst"],
        "organization_job_posted_at_range": HIRED14}),
])
# Public sector + education (owner 2026-11-23: "feel free to add pub sector or education
# universities"). Overrides the standing NAICS-92 exclusion for THIS lane only.
CAMPAIGNS["lane34-pubsector-edu"] = ("lane34-pubsector-edu-campaign-apollo.csv", [
    ("PE1-govedu-hiring-finance-data", {**US, "_cap": 300, "person_titles": ["CFO", "Controller", "Finance Director",
        "Director of Finance", "CIO", "IT Director", "Director of Administration", "VP Finance",
        "Comptroller", "Business Manager"],
        "organization_num_employees_ranges": ["100,5000"], "organization_naics_codes": ["92", "611"],
        "not_organization_naics_codes": ["5613", "5415", "5416"],
        "q_organization_job_titles": ["accountant", "financial analyst", "data analyst", "budget analyst",
                                      "erp analyst", "business intelligence"],
        "organization_job_posted_at_range": HIRED14}),
])
CAMPAIGNS["lane35-smb-analytics"] = ("lane35-smb-analytics-campaign-apollo.csv", [
    # Data & AI capacity lane. MSFT: Acme Corrugated Box - self-service reporting +50% on Fabric
    ("SA1-smb-mfg-hiring-analysts", {**US, "_cap": 300, "person_titles": ["CFO", "President", "CEO", "COO",
        "VP Finance", "Controller", "IT Director", "VP Operations"],
        "organization_num_employees_ranges": ["50,500"], "organization_naics_codes": ["31", "32", "33"],
        "q_organization_job_titles": ["data analyst", "business analyst", "reporting analyst",
                                      "financial analyst", "bi analyst", "power bi"],
        "organization_job_posted_at_range": HIRED14}),
])

TOTAL_CAP = {"databricks-lakehouse": 4000, "fabric-2": 4000, "m365-power-bi": 4000, "d365-fo-2": 4000, "bc-2": 4000}

CAMPAIGNS["uae-fo-finance"] = ("uae-fo-finance-campaign-apollo.csv", [
    ("UAE-Finance", {**UAE, "person_titles": ["CFO", "Chief Financial Officer", "Finance Director", "Head of Finance",
                                            "Financial Controller", "VP Finance", "Group CFO", "Group Finance Director"]})])
CAMPAIGNS["uae-fo-it"] = ("uae-fo-it-campaign-apollo.csv", [
    ("UAE-IT-ERP", {**UAE, "person_titles": ["CIO", "Chief Information Officer", "IT Director", "Head of IT", "IT Manager",
                                           "ERP Manager", "Head of ERP", "Dynamics 365 Manager",
                                           "Director of Business Systems", "Head of Digital Transformation"]})])
CAMPAIGNS["uae-fo-tax"] = ("uae-fo-tax-campaign-apollo.csv", [
    ("UAE-Tax", {**UAE, "person_titles": ["Head of Tax", "Tax Director", "Tax Manager", "VP Tax", "Group Tax Manager",
                                        "Indirect Tax Manager", "VAT Manager", "Senior Tax Manager"]})])


def search_ids(ap, filters, first_page_only, per_company=None):
    ids, page, per_org = [], 1, {}
    while True:
        data = ap._request("POST", "mixed_people/api_search",
                           json={**{k: v for k, v in COMMON.items() if not (k in ("organization_locations","person_locations") and "person_locations" in filters)}, **filters, "page": page, "per_page": 100})
        total = data.get("total_entries") or 0
        people = data.get("people") or []
        for p in people:
            if not p.get("id"):
                continue
            org = ((p.get("organization") or {}).get("name") or "").strip().lower()
            if per_company and org:
                if per_org.get(org, 0) >= per_company:
                    continue  # company already at its quota: never revealed, never charged
                per_org[org] = per_org.get(org, 0) + 1
            ids.append(p["id"])
        if first_page_only or not people or page * 100 >= total:
            return ids, total
        page += 1


def load(path, ids, emails):
    if path.exists():
        with path.open(newline="", encoding="utf-8-sig") as f:
            for r in csv.DictReader(f):
                ids.add(r["apollo_id"])
                emails.add(r["email"].lower())


def main():
    a = argparse.ArgumentParser()
    a.add_argument("campaign", choices=CAMPAIGNS)
    a.add_argument("--dry-run", action="store_true")
    args = a.parse_args()
    fname, segments = CAMPAIGNS[args.campaign]
    out = DL / fname
    ap = Apollo()

    seen, emails = set(), set()
    for p in DL.glob("*-campaign-apollo.csv"):   # this campaign (resume) + earlier ones (cross-campaign dedupe)
        load(p, seen, emails)

    if args.dry_run:
        for seg, filters in segments:
            pc = filters.get("_per_company")
            filters = {k: v for k, v in filters.items() if not k.startswith("_")}
            ids, total = search_ids(ap, filters, False, pc) if pc else (None, search_ids(ap, filters, True)[1])
            print(f"{seg}: Apollo total={total}" + (f", {len(ids)} after {pc}/company cap" if pc else ""))
        return

    new_file = not out.exists()
    total_cap = TOTAL_CAP.get(args.campaign)
    held = sum(1 for p in [out] if p.exists() for _ in csv.DictReader(p.open(encoding="utf-8-sig")))
    with out.open("a", newline="", encoding="utf-8") as f:
        w = csv.DictWriter(f, fieldnames=FIELDS)
        if new_file:
            w.writeheader()
        for seg, filters in segments:
            if total_cap and held >= total_cap:
                print(f"{seg}: skipped, file already holds {held} (cap {total_cap})")
                continue
            filters = dict(filters)
            cap = filters.pop("_cap", None)
            per_company = filters.pop("_per_company", None)
            if total_cap:
                cap = min(cap or 10**9, total_cap - held)
            ids, total = search_ids(ap, filters, False, per_company)
            todo = [i for i in dict.fromkeys(ids) if i not in seen]
            # Ask the vault which of these people we already own — before any credit is spent.
            owned = set()
            for n in range(0, len(todo), 2000):
                res = vault_post("/api/vault/check", {"person_ids": todo[n:n + 2000]})
                owned.update(res.get("known_ids", []) if res else [])
                # Prospect ledger (2026-12-08): skip anyone another channel owns
                # (agent-queued leads etc.) — no credit spent, no double-contact.
                res = vault_post("/api/ledger", {"action": "check", "apollo_ids": todo[n:n + 2000]})
                owned.update(res.get("owned_apollo_ids", []) if res else [])
            if owned:
                print(f"{seg}: {len(owned)} already owned (vault/ledger), skipped (no credits)")
            todo = [i for i in todo if i not in owned][:cap]
            seen.update(todo)
            print(f"{seg}: Apollo total={total}, {len(todo)} to reveal ({len(ids) - len(todo)} already held)")
            written = 0
            for n in range(0, len(todo), 10):
                batch = todo[n:n + 10]
                try:
                    data = ap._request("POST", "people/bulk_match",
                                       params={"reveal_personal_emails": "false"},
                                       json={"details": [{"id": i} for i in batch]})
                except ApolloCreditsError:
                    print("Credits exhausted - stopping.")
                    return
                matches = [p for p in (data.get("matches") or []) if p]
                known = vault_post("/api/vault/check", {"emails": [p.get("email") or "" for p in matches]})
                known = set(known.get("known", [])) if known else set()
                led = vault_post("/api/ledger", {"action": "check",
                                                "emails": [p.get("email") or "" for p in matches]})
                known |= {e.lower() for e in (led.get("owned_emails", []) if led else [])}
                vault_rows = []
                for p in matches:
                    email = (p.get("email") or "").strip()
                    if (not email or p.get("email_status") != "verified"
                            or email.lower() in emails or email.lower() in known):
                        continue
                    emails.add(email.lower())
                    org = p.get("organization") or {}
                    row = {
                        "email": email, "first_name": p.get("first_name", ""),
                        "last_name": p.get("last_name", ""), "title": p.get("title", ""),
                        "company": org.get("name", ""), "domain": org.get("primary_domain", ""),
                        "segment": seg, "apollo_id": p.get("id", ""),
                    }
                    w.writerow(row)
                    written += 1
                    held += 1
                    vault_rows.append({
                        **{k: row[k] for k in ("email", "first_name", "last_name", "title", "company", "domain")},
                        "email_status": "verified", "apollo_person_id": row["apollo_id"],
                        "linkedin_url": p.get("linkedin_url"), "city": p.get("city"),
                        "state": p.get("state"), "country": p.get("country"),
                        "source": "campaign",
                        "campaign": f"{out.stem.replace('-campaign-apollo', '')} · {seg}",
                        "acquired_at": datetime.now(timezone.utc).isoformat(), "credits_est": 1,
                    })
                f.flush()
                if vault_rows:
                    vault_post("/api/vault/ingest", {"rows": vault_rows})
                    # Claim ownership for the campaign channel (first claim wins).
                    vault_post("/api/ledger", {
                        "action": "claim", "channel": "campaign",
                        "ref": f"{out.stem.replace('-campaign-apollo', '')} · {seg}",
                        "rows": [{"email": r["email"], "apollo_id": r["apollo_person_id"],
                                  "company": r["company"], "company_domain": r["domain"]}
                                 for r in vault_rows]})
            print(f"{seg}: done, {written} rows written")
    print(f"CSV: {out}")


if __name__ == "__main__":
    main()
