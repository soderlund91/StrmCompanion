using System;
using System.Reflection;
using System.Text.Json;
using MediaBrowser.Model.Logging;
using MediaBrowser.Model.Serialization;

namespace StrmCompanion.Tests
{
    internal class NoOpLogger : DispatchProxy
    {
        public static ILogger Create() => DispatchProxy.Create<ILogger, NoOpLogger>();

        protected override object Invoke(MethodInfo method, object[] args) =>
            method.ReturnType.IsValueType && method.ReturnType != typeof(void)
                ? Activator.CreateInstance(method.ReturnType)
                : null;
    }

    // Stands in for Emby's serializer, which is not available outside the server.
    internal class JsonSerializerProxy : DispatchProxy
    {
        public static IJsonSerializer Create() => DispatchProxy.Create<IJsonSerializer, JsonSerializerProxy>();

        protected override object Invoke(MethodInfo method, object[] args)
        {
            if (method.Name == "SerializeToString")
                return JsonSerializer.Serialize(args[0], args[0].GetType());
            if (method.Name == "DeserializeFromString" && method.IsGenericMethod)
                return JsonSerializer.Deserialize((string)args[0], method.GetGenericArguments()[0]);
            throw new NotSupportedException(method.Name);
        }
    }
}
