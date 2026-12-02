import pytest

from coupon_clipper.nonproduct import is_non_product, normalize_code


@pytest.mark.parametrize(
    ("upc", "name"),
    [
        ("22147", "Example Item"),  # bag charge code
        ("0000000022147", "Example Item"),  # same, zero padded
        ("9400", "Example Item"),  # 94xx deposit or CRV
        ("9499", "Example Item"),
        ("9800", "Example Item"),  # 98xx deposit or CRV
        ("9751", "Example Item"),  # deposit or CRV
        ("22986", "Example Item"),  # donation
        ("5958", "Example Item"),  # instant savings placeholder
        ("000000001234", "BOTTLE DEPOSIT"),
        ("000000001234", "CA CRV 12 PACK"),
        ("000000001234", "Service Fee"),
        ("000000001234", "bag charge"),
        ("000000001234", "BAG  CHARGES"),
        ("000000001234", "Charity Donation"),
        ("000000001234", "INSTANT SAVINGS"),
    ],
)
def test_non_products(upc, name):
    assert is_non_product(upc, name)


@pytest.mark.parametrize(
    ("upc", "name"),
    [
        ("000000001002", "Example Coffee Beans"),  # FEE inside COFFEE
        ("000000001004", "Example Toffee Bar"),
        ("000000001005", "Example Bagels"),
        ("4048", "Example Limes"),  # short produce PLU
        ("94011", "Example Organic Bananas"),  # five digits, not 94xx
        ("940", "Example Item"),  # three digits, not 94xx
        ("19400", "Example Item"),
        ("000000009999", "Item name not found"),  # kept, by UPC
        ("000000001006", "Example Savings Club Crackers"),  # "savings" alone is fine
        ("000000001007", ""),
    ],
)
def test_real_products(upc, name):
    assert not is_non_product(upc, name)


def test_none_values_are_not_non_products():
    assert not is_non_product(None, None)


@pytest.mark.parametrize(
    ("raw", "expected"),
    [("0022147", "22147"), (" 4048 ", "4048"), ("0", "0"), ("000", "0"), ("", ""), (None, "")],
)
def test_normalize_code(raw, expected):
    assert normalize_code(raw) == expected
