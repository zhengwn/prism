"""Bundle LiteLLM's client without the standalone proxy dashboard."""

from PyInstaller.utils.hooks import collect_data_files, collect_submodules, copy_metadata

# PyInstaller includes imported Python modules in PYZ. Do not duplicate their
# sources as data. Keep the offline model catalog and tokenizer resources.
datas = copy_metadata("litellm") + collect_data_files(
    "litellm",
    excludes=["proxy/_experimental/**", "proxy/scalar/**", "proxy/swagger/**"],
)

# The native bridge and tokenizer loaders resolve Python modules dynamically.
# Keep all importable modules, including helpers shared with the proxy.
hiddenimports = collect_submodules("litellm")
